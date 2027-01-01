// OpenCode v1 (`@opencode-ai/plugin`) entrypoint: v1 calls `server()`.
// search_sessions and list_sessions read sessions through the SDK client;
// the db_* tools read v1's tables in opencode.db.
import type { Plugin } from "@opencode-ai/plugin"
import type * as db from "./db"
import { registerSkills } from "./skills"
import { buildTools, type SessionMeta, type SessionSource } from "./tools"

/** Normalize any session-shaped object into SessionMeta. */
export function mapSession(s: any): SessionMeta {
  return {
    id: s.id,
    title: s.title ?? "Untitled",
    created: s.time?.created ?? 0,
    agent: s.agent ?? undefined,
    model: typeof s.model === "string" ? s.model : (s.model?.id ?? undefined),
    parentID: s.parentID ?? s.parent_id ?? undefined,
  }
}

/** Resolve a single session ID into SessionMeta via the SDK. */
async function resolveSessionMeta(client: any, sessionID: string): Promise<SessionMeta> {
  try {
    const info = await client.session.get({ path: { id: sessionID } })
    if (info.data) {
      return mapSession(info.data)
    }
  } catch {
    // Fall back to minimal metadata
  }
  return { id: sessionID, title: sessionID, created: 0 }
}

async function fetchGlobalSessions(
  client: any,
  maxSessions: number,
): Promise<SessionMeta[]> {
  const sessions: SessionMeta[] = []
  let cursor: string | undefined
  // Access the underlying HTTP client which carries the in-process fetch shim.
  const httpClient = (client as any)._client

  while (sessions.length < maxSessions) {
    const query: Record<string, string> = {
      roots: "true",
      limit: String(Math.min(maxSessions - sessions.length, 50)),
      // Pass empty directory so the SDK rewrite interceptor skips injecting
      // the project directory, while the server treats "" as falsy (no filter).
      directory: "",
    }
    if (cursor) query.cursor = cursor

    const result = await httpClient.get({
      url: "/experimental/session",
      query,
    })

    const data = result.data
    if (!Array.isArray(data)) break

    for (const s of data) {
      sessions.push(mapSession(s))
    }

    const nextCursor = result.response?.headers?.get("x-next-cursor")
    if (!nextCursor) break
    cursor = nextCursor
  }

  return sessions
}

/** Fetch all local sessions via the SDK client. */
async function fetchLocalSessions(client: any): Promise<SessionMeta[]> {
  const result = await client.session.list()
  const sessions = (result.data ?? []).map(mapSession)
  sessions.sort((a: SessionMeta, b: SessionMeta) => b.created - a.created)
  return sessions
}

/** A session's messages through the SDK client, in the shared shape. */
async function fetchMessages(client: any, sessionID: string): Promise<db.SessionMessage[]> {
  const result = await client.session.messages({ path: { id: sessionID } })
  if (!result.data) return []
  return result.data.map((entry: any) => ({
    role: entry.info?.role ?? "unknown",
    timestamp: entry.info?.time?.created ?? 0,
    parts: entry.parts ?? [],
  }))
}

/** search_sessions' and list_sessions' sessions, through v1's SDK client. */
export function clientSource(client: any): SessionSource {
  return {
    resolve: (id) => resolveSessionMeta(client, id),
    listLocal: () => fetchLocalSessions(client),
    listGlobal: (max) => fetchGlobalSessions(client, max),
    messages: (id) => fetchMessages(client, id),
  }
}

export const server: Plugin = async (ctx) => ({
  config: async (config) => registerSkills(config),
  tool: buildTools({ source: clientSource(ctx.client), store: "v1" }),
})
