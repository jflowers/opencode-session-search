import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as db from "./db"
import plugin, { PLUGIN_ID } from "./index"
import { readBundledSkills, SKILLS_DIR, splitFrontmatter } from "./skills"
import { buildTools, TOOL_NAMES } from "./tools"
import { dbSource, v2Tools, type V2ToolInfo } from "./v2"

// OpenCode v2 2.6.7's own DDL for the tables the plugin reads (from an
// opencode.db that v2 2.6.7 created).
const V2_DDL = `
CREATE TABLE project ( id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_url_override text, icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer, time_active integer DEFAULT 0 NOT NULL, time_archived integer, sandboxes text NOT NULL, commands text );
CREATE TABLE session_v2 ( id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL, time_busy integer, time_idle integer, time_viewed integer, idle_outcome text, time_compacting integer, time_archived integer, time_suspended integer, resume_attempts integer DEFAULT 0 NOT NULL, doorbell integer DEFAULT false NOT NULL );
CREATE INDEX session_v2_project_idx ON session_v2 (project_id);
CREATE INDEX session_v2_parent_time_updated_idx ON session_v2 (parent_id, time_updated);
CREATE TABLE session_message ( id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL );
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
CREATE TABLE session_part ( message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, CONSTRAINT session_part_pk PRIMARY KEY(message_id, ordinal) );
CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);
`

const T0 = Date.now() - 60 * 60 * 1000

let tmpDir: string
let path: string

/** A v2 store: two projects; a root session with a child in project A, a root in project B. */
function buildFixture(file: string) {
  const d = new Database(file)
  d.exec(V2_DDL)
  const project = d.prepare(
    "INSERT INTO project (id, worktree, name, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?, '[]')",
  )
  project.run("prj_a", "/work/a", "alpha", T0, T0)
  project.run("prj_b", "/work/b", null, T0, T0)
  const session = d.prepare(
    "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, agent, model, cost, tokens_input, tokens_output, time_created, time_updated) " +
      "VALUES (?, ?, ?, ?, ?, ?, '2.6.7', ?, ?, ?, ?, ?, ?, ?)",
  )
  session.run("ses_a1", "prj_a", null, "proud-rocket", "/work/a", "Fix the login flow", "build", null, 0.5, 100, 20, T0 + 1000, T0 + 9000)
  session.run("ses_a2", "prj_a", "ses_a1", "calm-river", "/work/a", "Child task", "explore", '{"id":"mock-model","providerID":"mock"}', 0, 0, 0, T0 + 2000, T0 + 8000)
  session.run("ses_b1", "prj_b", null, "bright-sun", "/work/b", "Other project wombat", "build", null, 0, 0, 0, T0 + 3000, T0 + 7000)

  let seq = 0
  const message = d.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const msg = (id: string, sessionId: string, type: string, time: number, data: object) =>
    message.run(id, sessionId, type, ++seq, T0 + time, T0 + time, JSON.stringify({ time: { created: T0 + time }, ...data }))
  const partStmt = d.prepare(
    "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const part = (messageId: string, sessionId: string, ordinal: number, time: number, data: any) =>
    partStmt.run(messageId, sessionId, ordinal, data.type, data.type === "tool" ? data.id : null, T0 + time, T0 + time, JSON.stringify(data))

  // ses_a1: a user prompt, an assistant step (reasoning, text, a shell call), a compaction, the idle marker.
  msg("msg_a1_u", "ses_a1", "user", 1100, { text: "The login flow says connection refused", files: [] })
  msg("msg_a1_a", "ses_a1", "assistant", 1200, { agent: "build", model: { id: "mock-model", providerID: "mock" }, content: [] })
  part("msg_a1_a", "ses_a1", 0, 1210, { type: "reasoning", text: "Thinking about retry backoff" })
  part("msg_a1_a", "ses_a1", 1, 1220, { type: "text", text: "Let me check the server" })
  part("msg_a1_a", "ses_a1", 2, 1230, {
    type: "tool",
    id: "call_1",
    name: "shell",
    state: {
      status: "completed",
      input: { command: "curl localhost:8080" },
      content: [
        { type: "text", text: "curl: (7) connection refused" },
        { type: "text", text: "exit 7" },
      ],
      metadata: { exit: 7 },
    },
    time: { created: T0 + 1230 },
  })
  part("msg_a1_a", "ses_a1", 3, 1240, { type: "text", text: "   " })
  msg("msg_a1_c", "ses_a1", "compaction", 1300, { status: "completed", reason: "auto", summary: "SUMMARY-MARKER of the login work" })
  msg("msg_a1_r", "ses_a1", "compaction", 1350, { status: "running", reason: "auto", summary: "RUNNING-SUMMARY" })
  msg("msg_a1_i", "ses_a1", "idle", 1400, { outcome: "succeeded" })

  // ses_a2: a child session.
  msg("msg_a2_u", "ses_a2", "user", 2100, { text: "child question about the wombat", files: [] })
  msg("msg_a2_a", "ses_a2", "assistant", 2200, { agent: "explore", content: [] })
  part("msg_a2_a", "ses_a2", 0, 2210, { type: "text", text: "child reply: the wombat sleeps" })

  // ses_b1: another project; a failed call and one still streaming.
  msg("msg_b1_u", "ses_b1", "user", 3100, { text: "other wombat here", files: [] })
  msg("msg_b1_a", "ses_b1", "assistant", 3200, { agent: "build", content: [] })
  part("msg_b1_a", "ses_b1", 0, 3210, {
    type: "tool",
    id: "call_2",
    name: "read",
    state: { status: "error", input: { path: "/nope" }, error: { type: "unknown", message: "ERRMARK file missing" } },
    time: { created: T0 + 3210 },
  })
  part("msg_b1_a", "ses_b1", 1, 3220, {
    type: "tool",
    id: "call_3",
    name: "grep",
    state: { status: "streaming", input: '{"pattern":"STREAMMARK' },
    time: { created: T0 + 3220 },
  })
  d.close()
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "session-search-v2-test-"))
  path = join(tmpDir, "opencode.db")
  buildFixture(path)
})

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

const v2 = { store: "v2" as const, get path() { return path } }

describe("default export", () => {
  test("is a v1 module and a v2 plugin at once", () => {
    expect(plugin.id).toBe(PLUGIN_ID)
    expect(PLUGIN_ID).toBe("session-search")
    expect(typeof plugin.server).toBe("function")
    expect(typeof plugin.setup).toBe("function")
  })

  test("v1's server() still returns the config hook and the five tools", async () => {
    const hooks = await plugin.server({ client: {} } as any)
    expect(Object.keys(hooks.tool!).sort()).toEqual([...TOOL_NAMES].sort())
    expect(typeof hooks.config).toBe("function")
  })
})

describe("db on the v2 store", () => {
  test("v1's tables aren't there: the stores differ", () => {
    expect(() => db.searchSessions("login", { scope: "titles", path })).toThrow(/no such table: session/)
  })

  test("readSession reads session_v2 with its project, user text from the message, in order", () => {
    const result = db.readSession("ses_a1", { store: "v2", path })
    expect(result.session).toMatchObject({
      id: "ses_a1",
      title: "Fix the login flow",
      slug: "proud-rocket",
      directory: "/work/a",
      agent: "build",
      projectName: "alpha",
      projectWorktree: "/work/a",
      cost: 0.5,
      tokensInput: 100,
      tokensOutput: 20,
      timeCreated: T0 + 1000,
    })
    // The whitespace-only text part is skipped; a running compaction is not a summary yet.
    expect(result.parts.map((p) => [p.role, p.type, p.text])).toEqual([
      ["user", "text", "The login flow says connection refused"],
      ["assistant", "reasoning", "Thinking about retry backoff"],
      ["assistant", "text", "Let me check the server"],
      ["compaction", "text", "SUMMARY-MARKER of the login work"],
    ])
    expect(result.parts[0].messageId).toBe("msg_a1_u")
  })

  test("readSession returns tool calls with name, status and content", () => {
    const { parts } = db.readSession("ses_a1", { store: "v2", path, types: ["tool"] })
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({
      role: "assistant",
      type: "tool",
      tool: "shell",
      status: "completed",
      toolOutput: "curl: (7) connection refused\nexit 7",
    })
  })

  test("readSession desc order and limit keep the newest parts", () => {
    const result = db.readSession("ses_a1", { store: "v2", path, order: "desc", limit: 2 })
    expect(result.order).toBe("desc")
    expect(result.truncated).toBe(true)
    expect(result.parts.map((p) => p.text)).toEqual(["SUMMARY-MARKER of the login work", "Let me check the server"])
  })

  test("readSession throws for an unknown session", () => {
    expect(() => db.readSession("ses_nope", { store: "v2", path })).toThrow(/not found/)
  })

  test("titles scope searches session_v2", () => {
    const result = db.searchSessions("LOGIN fix", { scope: "titles", ...v2 })
    expect(result.matches.map((m) => m.sessionId)).toEqual(["ses_a1"])
    expect(result.matches[0].directory).toBe("/work/a")
  })

  test("global scope matches user text, assistant parts and tool content", () => {
    const result = db.searchSessions('"connection refused"', v2)
    expect(result.scope).toBe("global")
    const found = result.matches.map((m) => [m.sessionId, m.role, m.type]).sort()
    expect(found).toEqual([
      ["ses_a1", "assistant", "tool"],
      ["ses_a1", "user", "text"],
    ])
    for (const m of result.matches) expect(String(m.snippet).toLowerCase()).toContain("connection refused")
    expect(result.matches[0].title).toBe("Fix the login flow")
  })

  test("types filters on v2's part type", () => {
    const result = db.searchSessions('"connection refused"', { ...v2, types: ["tool"] })
    expect(result.matches.map((m) => m.type)).toEqual(["tool"])
  })

  test("session scope and grouping", () => {
    const inSession = db.searchSessions("wombat", { ...v2, sessionId: "ses_a2" })
    expect(inSession.scope).toBe("session")
    expect(inSession.matches.map((m) => m.role)).toEqual(["user", "assistant"])

    const grouped = db.searchSessions("wombat", { ...v2, groupBySession: true })
    expect(grouped.sessions!.map((h) => [h.sessionId, h.matchCount])).toEqual([
      ["ses_a2", 2],
      ["ses_b1", 1],
    ])
    expect(grouped.sessions![0].snippets).toHaveLength(2)
  })

  test("since_days drops older parts", () => {
    expect(db.searchSessions("wombat", { ...v2, sinceDays: 1 }).matches).toHaveLength(3)
    const old = join(tmpDir, "old.db")
    buildFixture(old)
    const d = new Database(old)
    d.exec("UPDATE session_part SET time_created = 0; UPDATE session_message SET time_created = 0")
    d.close()
    expect(db.searchSessions("wombat", { store: "v2", path: old, sinceDays: 1 }).matches).toHaveLength(0)
  })

  test("query runs raw SQL against the given file", () => {
    const result = db.query("SELECT count(*) AS n FROM session_v2", { path })
    expect(result.rows).toEqual([{ n: 3 }])
  })

  test("listSessionsV2 filters by project, parent and roots, newest first", () => {
    const ids = (rows: db.V2SessionRow[]) => rows.map((r) => r.id)
    expect(ids(db.listSessionsV2({ path }))).toEqual(["ses_b1", "ses_a2", "ses_a1"])
    expect(ids(db.listSessionsV2({ projectId: "prj_a", path }))).toEqual(["ses_a2", "ses_a1"])
    expect(ids(db.listSessionsV2({ rootsOnly: true, path }))).toEqual(["ses_b1", "ses_a1"])
    expect(ids(db.listSessionsV2({ parentId: "ses_a1", path }))).toEqual(["ses_a2"])
    expect(ids(db.listSessionsV2({ rootsOnly: true, limit: 1, path }))).toEqual(["ses_b1"])
  })

  test("sessionMessagesV2 gives each message its parts in v1's shape", () => {
    const messages = db.sessionMessagesV2("ses_b1", path)
    expect(messages.map((m) => [m.role, m.timestamp])).toEqual([
      ["user", T0 + 3100],
      ["assistant", T0 + 3200],
    ])
    expect(messages[0].parts).toEqual([{ type: "text", text: "other wombat here" }])
    expect(messages[1].parts).toEqual([
      { type: "tool", tool: "read", callID: "call_2", state: { status: "error", input: { path: "/nope" }, error: "ERRMARK file missing" } },
      { type: "tool", tool: "grep", callID: "call_3", state: { status: "pending", input: undefined, raw: '{"pattern":"STREAMMARK' } },
    ])
    const a1 = db.sessionMessagesV2("ses_a1", path)
    expect(a1[1].parts[2]).toEqual({
      type: "tool",
      tool: "shell",
      callID: "call_1",
      state: { status: "completed", input: { command: "curl localhost:8080" }, output: "curl: (7) connection refused\nexit 7" },
    })
  })
})

/** The five tools as v2 registers them, over the fixture, for project A. */
function fixtureTools(projectId = "prj_a"): Map<string, V2ToolInfo> {
  const tools = buildTools({ source: dbSource({ projectId, path }), store: "v2", path })
  return new Map(v2Tools(tools).map((t) => [t.name, t]))
}

const call = { sessionID: "ses_current", messageID: "msg_1", agent: "build" }

describe("v2 tools over the v2 store", () => {
  test("search_sessions searches the current project's sessions by default", async () => {
    const result = await fixtureTools().get("search_sessions")!.execute({ query: "wombat" }, call)
    expect(result.content).toContain("Session ID: ses_a2")
    expect(result.content).not.toContain("ses_b1")
    expect(result.metadata).toMatchObject({ scanned: 2, matchingSessions: 1, totalMatches: 2 })
    expect(result.metadata!.title).toContain("Searched 2 sessions")
  })

  test("search_sessions global scans root sessions of every project", async () => {
    const result = await fixtureTools().get("search_sessions")!.execute({ query: "wombat", global: true }, call)
    expect(result.content).toContain("Session ID: ses_b1")
    expect(result.metadata).toMatchObject({ scanned: 2, matchingSessions: 1 })
  })

  test("search_sessions by parent, by id, and at tool depth", async () => {
    const search = fixtureTools().get("search_sessions")!
    const children = await search.execute({ query: "wombat", parent_session_id: "ses_a1" }, call)
    expect(children.content).toContain("Session ID: ses_a2")
    expect(children.content).toContain("Agent: explore")
    expect(children.content).toContain("Model: mock-model")

    const tool = await search.execute({ query: "ERRMARK", session_id: "ses_b1", depth: "tool" }, call)
    expect(tool.content).toContain("[assistant] ERRMARK file missing")
    const streaming = await search.execute({ query: "streammark", session_ids: ["ses_b1", "ses_missing"], depth: "both" }, call)
    expect(streaming.metadata).toMatchObject({ scanned: 2, matchingSessions: 1 })

    const conversationOnly = await search.execute({ query: "ERRMARK", session_id: "ses_b1" }, call)
    expect(conversationOnly.content).toBe("No matches found.")
  })

  test("list_sessions lists the current project, or roots everywhere", async () => {
    const list = fixtureTools().get("list_sessions")!
    const local = await list.execute({}, call)
    expect(local.metadata).toMatchObject({ count: 2 })
    expect(local.content.indexOf("ID: ses_a2")).toBeLessThan(local.content.indexOf("ID: ses_a1"))
    expect(local.content).toContain("Parent: ses_a1")
    const global = await list.execute({ global: true, max_sessions: 5 }, call)
    expect(global.content).toContain("ID: ses_b1")
    expect(global.content).not.toContain("ID: ses_a2")
    const none = await fixtureTools("prj_unknown").get("list_sessions")!.execute({}, call)
    expect(none.content).toBe("No sessions found.")
  })

  test("db_read_session, db_search and db_query read v2's tables", async () => {
    const tools = fixtureTools()
    const read = await tools.get("db_read_session")!.execute({ session_id: "ses_a1", types: ["text", "tool"] }, call)
    expect(read.content).toContain("## Fix the login flow")
    expect(read.content).toContain("Project: alpha — /work/a")
    expect(read.content).toContain("assistant/tool shell → completed")
    expect(read.content).toContain("curl: (7) connection refused")

    const search = await tools.get("db_search")!.execute({ query: "wombat", group_by_session: true }, call)
    expect(search.content).toContain("## Child task — ses_a2")
    expect(search.metadata).toMatchObject({ scope: "global", sessions: 2 })

    const q = await tools.get("db_query")!.execute({ sql: "SELECT id FROM session_v2 ORDER BY id" }, call)
    expect(q.content).toBe('3 rows in 0 ms\n{"id":"ses_a1"}\n{"id":"ses_a2"}\n{"id":"ses_b1"}'.replace("0 ms", `${q.metadata!.elapsedMs} ms`))
  })

  test("invalid input is rejected with the schema's message", async () => {
    const search = fixtureTools().get("search_sessions")!
    await expect(search.execute({}, call)).rejects.toThrow(/invalid search_sessions input/)
    await expect(search.execute({ query: "x", depth: "everything" }, call)).rejects.toThrow(/depth/)
  })

  test("db_query's description names v2's tables", () => {
    const description = fixtureTools().get("db_query")!.description
    expect(description).toContain("session_v2, session_message, session_part")
  })
})

type Registration = { dispose: () => Promise<void> }

/** A stand-in for v2's plugin context: records what setup registers, and its disposals. */
function fakeV2Context() {
  const tools = new Map<string, V2ToolInfo>()
  const skills = new Map<string, any>()
  let disposed = 0
  const registration: Registration = { dispose: async () => void disposed++ }
  const ctx = {
    location: { directory: "/work/a", project: { id: "prj_a", directory: "/work/a", canonical: "/work/a" } },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({ get: (id: string) => tools.get(id), add: (t: V2ToolInfo) => tools.set(t.name, t) })
        return registration
      },
    },
    skill: {
      transform: async (cb: (editor: any) => void) => {
        cb({ get: (id: string) => skills.get(id), add: (s: any) => skills.set(s.id, s) })
        return registration
      },
    },
  }
  return { ctx, tools, skills, disposed: () => disposed }
}

describe("v2 setup", () => {
  test("registers the five tools as direct tools with JSON Schema input", async () => {
    const fake = fakeV2Context()
    await plugin.setup(fake.ctx as any)
    expect([...fake.tools.keys()].sort()).toEqual([...TOOL_NAMES].sort())
    const search = fake.tools.get("search_sessions")!
    expect(search.options).toEqual({ codemode: false })
    expect(search.input.type).toBe("object")
    expect(search.input.$schema).toBeUndefined()
    expect(search.input.required).toEqual(["query"])
    expect((search.input.properties as any).depth.enum).toEqual(["conversation", "tool", "both"])
    expect(fake.tools.get("db_read_session")!.input.required).toEqual(["session_id"])
    expect(fake.tools.get("db_query")!.input.required).toEqual(["sql"])
  })

  test("registers the bundled opencode-db skill, and disposes everything on cleanup", async () => {
    const fake = fakeV2Context()
    const cleanup = (await plugin.setup(fake.ctx as any)) as () => Promise<void>
    const skill = fake.skills.get("opencode-db")
    expect(skill).toMatchObject({ id: "opencode-db", name: "opencode-db", path: join(SKILLS_DIR, "opencode-db", "SKILL.md") })
    expect(skill.description).toContain("db_query")
    expect(skill.content.startsWith("---")).toBe(false)
    expect(skill.content).toContain("# opencode session database")
    await cleanup()
    expect(fake.disposed()).toBe(2)
  })

  test("leaves a tool another plugin already registered", async () => {
    const fake = fakeV2Context()
    const theirs = { name: "db_query", description: "theirs" } as V2ToolInfo
    fake.tools.set("db_query", theirs)
    await plugin.setup(fake.ctx as any)
    expect(fake.tools.get("db_query")).toBe(theirs)
  })

  test("disposes what it registered when a later registration fails", async () => {
    const fake = fakeV2Context()
    fake.ctx.skill.transform = async () => {
      throw new Error("skill domain down")
    }
    await expect(plugin.setup(fake.ctx as any)).rejects.toThrow(/skill domain down/)
    expect(fake.disposed()).toBe(1)
  })
})

describe("bundled skills for v2", () => {
  test("readBundledSkills reads each SKILL.md", () => {
    const skills = readBundledSkills()
    expect(skills.map((s) => s.id)).toEqual(["opencode-db"])
  })

  test("splitFrontmatter separates fields from the body", () => {
    const { fields, body } = splitFrontmatter('---\nname: x\ndescription: "a b"\nmetadata:\n  k: v\n---\n\nBody\n')
    expect(fields).toEqual({ name: "x", description: "a b" })
    expect(body).toBe("Body\n")
    expect(splitFrontmatter("no frontmatter")).toEqual({ fields: {}, body: "no frontmatter" })
  })

  test("readBundledSkills returns nothing for a missing dir", () => {
    expect(readBundledSkills(join(tmpdir(), "no-such-skills-dir-9f3"))).toEqual([])
  })
})
