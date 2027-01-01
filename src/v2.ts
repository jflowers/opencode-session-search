// OpenCode v2 (`@opencode/plugin`) entrypoint: v2 calls `setup(ctx)`.
//
// The same five tools and skill as v1, mapped onto v2's domains:
// - tools: `ctx.tool.transform`, with JSON Schema input made from the shared
//   zod args (which also validate each call), returning `{ content, metadata }`
// - v1's config `skills.paths`: `ctx.skill.transform`
//
// v2 gives a plugin no client that returns a session's messages, and it
// keeps sessions in its own tables (session_v2, session_message,
// session_part), so every tool here reads v2's store in opencode.db:
// search_sessions and list_sessions through dbSource, the db_* tools with
// store "v2". The current project is the plugin instance's location.
import type { Plugin } from "@opencode/plugin"
import { tool, type ToolDefinition, type ToolResult } from "@opencode-ai/plugin/tool"
import * as db from "./db"
import { readBundledSkills } from "./skills"
import { buildTools, type SessionMeta, type SessionSource } from "./tools"

const z = tool.schema

type Registration = { dispose: () => Promise<void> }

/** The JSON Schema v2 shows the model for a tool's arguments. */
export function inputSchema(args: ToolDefinition["args"]): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(z.object(args)) as Record<string, unknown>
  return schema
}

/** A shared tool result as v2's tool result: the text as `content`, the rest in `metadata`. */
export function toV2Result(result: ToolResult) {
  if (typeof result === "string") return { content: result }
  return { content: result.output, metadata: { ...result.metadata, ...(result.title ? { title: result.title } : {}) } }
}

/** A stored model ref (JSON `{ id, providerID }`) as its id; anything else as it is. */
function modelId(model: string | null): string | undefined {
  if (!model) return undefined
  try {
    const parsed = JSON.parse(model)
    if (typeof parsed === "object" && parsed !== null && typeof parsed.id === "string") return parsed.id
  } catch {}
  return model
}

function toSessionMeta(row: db.V2SessionRow): SessionMeta {
  return {
    id: row.id,
    title: row.title ?? "Untitled",
    created: row.timeCreated,
    agent: row.agent ?? undefined,
    model: modelId(row.model),
    parentID: row.parentId ?? undefined,
  }
}

/**
 * search_sessions' and list_sessions' sessions, from v2's tables: the
 * current project's (`projectId`) for local lists, root sessions of every
 * project for global ones, as v1's client lists them.
 */
export function dbSource(opts: { projectId?: string; path?: string } = {}): SessionSource {
  const { projectId, path } = opts
  return {
    async resolve(id) {
      try {
        const row = db.getSessionV2(id, path)
        if (row) return toSessionMeta(row)
      } catch {
        // Fall back to minimal metadata
      }
      return { id, title: id, created: 0 }
    },
    async listLocal() {
      // With no project to scope to, list nothing rather than every project's sessions.
      if (!projectId) return []
      return db.listSessionsV2({ projectId, path }).map(toSessionMeta)
    },
    async listGlobal(maxSessions) {
      return db.listSessionsV2({ rootsOnly: true, limit: maxSessions, path }).map(toSessionMeta)
    },
    async messages(id) {
      return db.sessionMessagesV2(id, path)
    },
  }
}

/** A v2 tool's registration: what `ctx.tool.transform`'s editor adds. */
export type V2ToolInfo = {
  name: string
  description: string
  input: Record<string, unknown>
  options: { codemode: false }
  execute: (input: unknown, context: { sessionID: string; messageID?: string; agent?: string }) => Promise<{
    content: string
    metadata?: Record<string, unknown>
  }>
}

/** The shared tools as v2 tools. */
export function v2Tools(tools: Record<string, ToolDefinition>): V2ToolInfo[] {
  return Object.entries(tools).map(([name, def]) => {
    const validator = z.object(def.args)
    return {
      name,
      description: def.description,
      input: inputSchema(def.args),
      // Direct tools, as on v1, not v2's Code Mode catalog: the skill names them.
      options: { codemode: false },
      execute: async (input, context) => {
        const parsed = validator.safeParse(input ?? {})
        if (!parsed.success) throw new Error(`invalid ${name} input: ${z.prettifyError(parsed.error)}`)
        // The tools read nothing from v1's tool context.
        const v1Context = { sessionID: context.sessionID, messageID: context.messageID, agent: context.agent }
        return toV2Result(await def.execute(parsed.data, v1Context as any))
      },
    }
  })
}

export async function setup(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const infos = v2Tools(buildTools({ source: dbSource({ projectId: ctx.location?.project?.id }), store: "v2" }))
  const skills = readBundledSkills()
  const registrations: Registration[] = []

  try {
    registrations.push(
      await ctx.tool.transform((editor) => {
        for (const info of infos) {
          if (editor.get(info.name)) continue
          editor.add(info as Parameters<typeof editor.add>[0])
        }
      }),
    )

    registrations.push(
      await ctx.skill.transform((editor) => {
        for (const skill of skills) {
          if (editor.get(skill.id)) continue
          editor.add(skill as unknown as Parameters<typeof editor.add>[0])
        }
      }),
    )
  } catch (err) {
    await Promise.allSettled(registrations.map((r) => r.dispose()))
    throw err
  }

  return async () => {
    await Promise.allSettled(registrations.map((r) => r.dispose()))
  }
}
