import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The skills this package ships, at the package root next to src/. */
export const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "skills")

/**
 * Adds the bundled skills directory to opencode's `skills.paths`, so the
 * skills load wherever the plugin does (npm or a checkout) with nothing to
 * link into ~/.config/opencode. The plugin SDK's Config type doesn't declare
 * `skills` yet, but opencode reads it at runtime.
 */
export function registerSkills(config: object, dir: string = SKILLS_DIR): void {
  const cfg = config as { skills?: { paths?: string[] } }
  cfg.skills ??= {}
  cfg.skills.paths ??= []
  if (!cfg.skills.paths.includes(dir)) cfg.skills.paths.push(dir)
}

/** A bundled skill in the shape v2's `ctx.skill.transform` editor adds. */
export type BundledSkill = {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

/**
 * Reads the bundled skills for OpenCode v2. v2 has no `config` hook to add
 * `skills.paths` through; a plugin registers each skill with
 * `ctx.skill.transform` instead.
 * Each `<name>/SKILL.md` becomes one skill, its id and name from the
 * frontmatter's `name` (else the directory), `content` the body without the
 * frontmatter, as v2 itself stores SKILL.md skills.
 */
export function readBundledSkills(dir: string = SKILLS_DIR): BundledSkill[] {
  const out: BundledSkill[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir).sort()
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry, "SKILL.md")
    if (!existsSync(path)) continue
    const { fields, body } = splitFrontmatter(readFileSync(path, "utf8"))
    const name = fields.name || entry
    out.push({
      id: name,
      name,
      ...(fields.description ? { description: fields.description } : {}),
      path,
      content: body,
    })
  }
  return out
}

/** Top-level `key: value` lines of a `---` frontmatter block, and the body after it. */
export function splitFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!kv) continue
    let value = kv[2]!.trim()
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    if (value) fields[kv[1]!] = value
  }
  return { fields, body: text.slice(match[0].length).replace(/^\r?\n/, "") }
}
