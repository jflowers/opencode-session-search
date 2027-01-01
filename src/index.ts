// One package for OpenCode v1 and v2. v1 (1.18.29 or newer) reads the
// object's `server` and calls it; v2 reads `id` and calls `setup`. The two
// share the tools (./tools) but nothing translates one API into the other:
// ./v1 and ./v2 each map their own.
import type { PluginModule } from "@opencode-ai/plugin"
import { define } from "@opencode/plugin/promise/plugin"
import { server } from "./v1"
import { setup } from "./v2"

export const PLUGIN_ID = "session-search"

const plugin = {
  ...define({ id: PLUGIN_ID, setup }),
  server,
} satisfies PluginModule

export default plugin
