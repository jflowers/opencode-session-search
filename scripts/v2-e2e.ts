// End-to-end check of the published package under a real OpenCode v2 binary.
//
//   bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>
//
// Installs the tarball (what npm would publish) into a fresh directory, and
// runs `opencode run` twice in an isolated HOME/XDG world against a scripted
// OpenAI-compatible mock model:
//
//   1. a first session, in which the user mentions a marker word and the
//      model answers with it, so v2 stores it in its own tables;
//   2. a second session in the same project, in which the model calls each
//      of the plugin's five tools in turn: list_sessions, search_sessions,
//      db_search, db_read_session (on the first session's id, taken from
//      list_sessions' result) and db_query;
//   3. the requests v2 sends must carry the five tools as direct tools and
//      the bundled skill, and each tool result must show the first session
//      as read from v2's store.
//
// Exits non-zero, naming what failed, on any mismatch.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [binArg, tarballArg] = process.argv.slice(2)
if (!binArg || !tarballArg) {
  console.error("usage: bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>")
  process.exit(2)
}
const bin = resolve(binArg)
const tarball = resolve(tarballArg)

const MARKER = "ZEBRA-MARKER-42"
const TOOLS = ["search_sessions", "list_sessions", "db_query", "db_read_session", "db_search"]

const failures: string[] = []
function check(ok: unknown, what: string) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}

async function run(cmd: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs)
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return { code, out: out + err }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "session-search-v2-e2e-")))
const home = join(root, "home")
const work = join(root, "work")
const install = join(root, "install")
for (const d of [home, work, install]) mkdirSync(d, { recursive: true })
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_STATE_HOME: join(home, ".local", "state"),
}

try {
  // The package as npm would install it, with its own dependencies.
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "e2e-install", private: true }))
  const npm = await run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: install,
    env: { ...env, HOME: process.env.HOME ?? home },
    timeoutMs: 300_000,
  })
  if (npm.code !== 0) throw new Error(`npm install failed:\n${npm.out}`)
  const pkgDir = join(install, "node_modules", "opencode-session-searcher")

  const mod = (await import(join(pkgDir, "src", "index.ts"))).default
  check(
    typeof mod.server === "function" && typeof mod.setup === "function" && mod.id === "session-search",
    "the installed package exports id, setup() and server()",
  )

  // The scripted model. Title requests carry no tools; agent requests do.
  const requests: any[] = []
  let titles = 0
  let phase: "first" | "second" = "first"
  let turn = 0
  let firstSessionId: string | undefined
  const sse = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const toolCall = (id: string, name: string, args: object) =>
    sse({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null) +
    sse({}, "tool_calls")
  const text = (content: string) => sse({ role: "assistant", content }, null) + sse({}, "stop")
  const toolResults = (r: any): string[] =>
    (r?.messages ?? []).filter((m: any) => m.role === "tool").map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => ({}))
      let out: string
      if (!Array.isArray(body.tools) || body.tools.length === 0) {
        out = text(`e2e session ${++titles}`)
      } else if (phase === "first") {
        out = text(`Noted the ${MARKER} incident.`)
      } else {
        requests.push(body)
        turn++
        if (turn === 1) out = toolCall("call_list", "list_sessions", {})
        else if (turn === 2) {
          const listed = toolResults(body).at(-1) ?? ""
          const ids = [...listed.matchAll(/ID: (ses_\w+)/g)].map((m) => m[1])
          // Newest first: the second (current) session, then the first.
          firstSessionId = ids.at(-1)
          out = toolCall("call_search", "search_sessions", { query: MARKER.toLowerCase() })
        } else if (turn === 3) out = toolCall("call_db_search", "db_search", { query: MARKER, scope: "global" })
        else if (turn === 4) out = toolCall("call_read", "db_read_session", { session_id: firstSessionId ?? "ses_unknown" })
        else if (turn === 5) out = toolCall("call_query", "db_query", { sql: "SELECT count(*) AS n FROM session_v2" })
        else out = text("done")
      }
      return new Response(out + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })

  writeFileSync(
    join(work, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [pkgDir],
        providers: {
          mock: {
            name: "Mock",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "mock-key" },
            models: { "mock-model": { name: "Mock Model" } },
          },
        },
        agent: {
          build: { name: "Build", description: "e2e", mode: "primary", model: "mock/mock-model", system: "You are a build agent." },
        },
      },
      null,
      2,
    ),
  )
  await run(["git", "init", "-q"], { cwd: work, env, timeoutMs: 30_000 })

  const version = await run([bin, "--version"], { cwd: work, env, timeoutMs: 30_000 })
  console.log(`opencode ${version.out.trim()}`)
  check(/^opencode v?2\./.test(version.out.trim()), "the binary is OpenCode v2")

  const opencode = (prompt: string) =>
    run([bin, "run", "--standalone", "--auto", "--agent", "build", prompt], { cwd: work, env, timeoutMs: 180_000 })

  // 1. The first session, stored by v2.
  const first = await opencode(`Remember the ${MARKER} incident from the login service.`)
  check(first.code === 0, `the first opencode run exited 0 (got ${first.code})`)
  if (first.code !== 0) console.log(first.out)

  // 2. The second session drives the tools.
  phase = "second"
  const second = await opencode("Look up what we discussed before.")
  server.stop(true)
  check(second.code === 0, `the second opencode run exited 0 (got ${second.code})`)
  if (second.code !== 0) console.log(second.out)

  // 3. What v2 sent the model.
  check(requests.length === 6, `the model got 6 agent requests in the second session (got ${requests.length})`)
  const toolNames = (requests[0]?.tools ?? []).map((t: any) => t.function?.name)
  for (const name of TOOLS) check(toolNames.includes(name), `v2 offers ${name} as a direct tool`)
  const system = JSON.stringify((requests[0]?.messages ?? []).filter((m: any) => m.role === "system"))
  check(system.includes("<id>opencode-db</id>"), "v2 lists the bundled opencode-db skill")

  const result = (i: number) => toolResults(requests[i]).at(-1) ?? ""
  const listed = result(1)
  check(/Found 2 sessions/.test(listed) && listed.includes("e2e session 1"), "list_sessions lists both sessions of this project from session_v2")
  check(typeof firstSessionId === "string", "list_sessions' result carries the first session's id")

  const searched = result(2)
  check(
    searched.includes(`Session ID: ${firstSessionId}`) && searched.includes(`[user] Remember the ${MARKER}`) && searched.includes(`[assistant] Noted the ${MARKER}`),
    "search_sessions finds the marker in the first session's user and assistant messages",
  )

  const dbSearched = result(3)
  check(dbSearched.includes(`Scope: global`) && dbSearched.includes(firstSessionId ?? "-") && /\[user\/text\]/.test(dbSearched) && /\[assistant\/text\]/.test(dbSearched), "db_search finds the marker across v2's messages and parts")

  const read = result(4)
  check(read.includes("## e2e session 1") && read.includes(`Remember the ${MARKER}`) && read.includes(`Noted the ${MARKER}`), "db_read_session reads the first session from v2's tables")
  check(/user\/text\]/.test(read) && /assistant\/text\]/.test(read), "db_read_session labels the user and assistant parts")

  const queried = result(5)
  check(/"n":2/.test(queried), "db_query runs SQL against v2's opencode.db")

  if (failures.length > 0) {
    for (let i = 1; i < requests.length; i++) console.log(`--- tool result ${i}:\n${result(i)}`)
  }
} catch (err) {
  check(false, `e2e run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
} finally {
  if (!process.env.KEEP_E2E_ROOT) rmSync(root, { recursive: true, force: true })
  else console.log(`kept ${root}`)
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log("\nall v2 checks passed")
