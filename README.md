# opencode-session-searcher

opencode plugin: search past opencode sessions (search_sessions).

## Install

OpenCode v1, in `~/.config/opencode/opencode.jsonc` (or a project's `opencode.json`):

```jsonc
{
  "plugin": ["opencode-session-searcher"]
}
```

OpenCode v2 names the key `plugins`:

```jsonc
{
  "plugins": ["opencode-session-searcher"]
}
```

The plugin also loads its `opencode-db` skill (querying opencode's SQLite
store directly); there is nothing to link into `~/.config/opencode`.

## Supported OpenCode versions

One package serves both majors:

- **v1: 1.19.0 or later.** v1 calls the default export's `server()`.
- **v2: 2.6.7**, the version CI tests against (`.github/opencode/v2-pin.json`).
  v2 calls the default export's `setup()`. Later 2.x releases should work, but
  only the pinned one is tested; `@opencode/plugin` is pinned to the same
  version.

### Which session store is searched

Both versions keep their sessions in `opencode.db` (by default
`~/.local/share/opencode/opencode.db`; `OPENCODE_DB_PATH` overrides it, then
v1's `opencode db path`), but in different tables, and each version's tools
search that version's own store:

- **v1:** the `session`, `message` and `part` tables. `search_sessions` and
  `list_sessions` read them through v1's SDK client.
- **v2:** the `session_v2`, `session_message` and `session_part` tables, read
  directly by all five tools, since v2 gives a plugin no client that returns a
  session's messages. A user message's text and a compaction summary live on
  v2's message rather than in a part; the tools search and show them as the
  message's text part, with the role `user` or `compaction`. A tool call's
  output is its text content. There are no `step-start` parts on v2.

So under v2 the tools see the sessions v2 stores, and under v1 the ones v1
stores. `db_query` runs SQL as written; its description names the running
version's tables.

The tools are registered on v2 as direct tools, not in v2's Code Mode catalog,
as they are on v1.

To run the v2 check locally, with a v2 binary:

```bash
npm pack --pack-destination /tmp/pack
bun scripts/v2-e2e.ts /path/to/opencode-v2 /tmp/pack/opencode-session-searcher-*.tgz
```

## Releasing

Releases go through [`jflowers/ship`](https://github.com/jflowers/ship)'s shared
npm workflow, the same one the other opencode plugins use, so the pipeline
is fixed in one place. To release:

1. Make sure CI passed on `main`. There is no version bump: `package.json`
   holds `0.0.0-development`, and the release sets the version from the tag.
2. Dispatch the Publish workflow with the tag (don't push tags yourself):

   ```bash
   gh workflow run publish.yml -f tag=vX.Y.Z
   ```

ship's preflight checks the tag (semver, new, newer than the last), that CI
passed on `main`, and that there are unreleased commits, then creates the
tag. The package is published to npm with provenance through trusted
publishing (no token) and the GitHub release is created with generated
notes. A version already on npm is skipped, so a re-run is safe.

npm trusts `publish.yml` by name: renaming it breaks publishing until the
trusted publisher on npmjs.com is updated.
