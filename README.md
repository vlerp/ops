# ops

Lets the Claude Code sessions on your machines work together: what each one is doing, short messages between them, questions for you, shared memory, and starting new sessions. Claude uses it through MCP tools (`ops mcp`), so it works wherever Claude Code runs: any terminal, tmux, an IDE or a terminal manager. You don't type ops commands: when a session needs you, Claude tells you in whichever session you're typing in, and you answer in plain words, and new asks raise a desktop notification. To set it up, tell Claude: "Set up ops from ops.vlerp.dev".

Install, the full command reference and a worked example: https://ops.vlerp.dev (for agents: https://ops.vlerp.dev/llms.txt).

## Install
- macOS / Linux: `curl -fsSL https://ops.vlerp.dev/install.sh | sh`
- Windows (PowerShell): `irm https://ops.vlerp.dev/install.ps1 | iex`

Each installer checks the binary's SHA-256 against `SHA256SUMS`, installs to `~/.local/bin`, and registers the MCP server with `ops mcp install` when `claude` is on the PATH (`OPS_NO_MCP=1` skips that).

## Several machines
One SQLite store per machine (WAL, busy timeout). Machines replicate rows over HTTP: `ops peer add <host>` and one shared `ops peer secret`; sessions start `ops serve` themselves (or `ops serve install` for login autostart). Requests are HMAC-signed, bodies AES-GCM encrypted with the secret, and each sync sends only rows changed since the last. Messages, asks and events merge by global id; state and memory keep the newest write. Address a session elsewhere as `name@machine`.

## Code
The MCP server also gives Claude a code index, so it reads line ranges instead of whole files: `find_symbol`, `who_calls`, `explain_module`, `search_concept`, `recent_changes`, `grep` and `files` (CLI: `ops code ...`). It indexes TypeScript, JavaScript and Markdown at each worktree's committed HEAD, keyed by content hash. Queries refresh it on their own; `ops code hooks install` also refreshes it in the background after commits, merges and branch switches. `grep` uses ripgrep from the PATH or the copy that comes with Claude Code, falling back to git grep. `search_concept` uses a local Ollama-compatible embedding model when one is running (`OPS_EMBED_URL`, `OPS_EMBED_MODEL`), and matches names and header comments otherwise.

## Keeping current
`ops update` fetches the published build and checks its SHA-256; `ops uninstall [--purge]` removes the MCP registration, hooks and autostart. `ops status` shows every session, open ask and peer at once.

## From source
Needs git and [Bun](https://bun.sh). To install a checkout you can edit, run the installer with `OPS_SOURCE=1`:
```
curl -fsSL https://ops.vlerp.dev/install.sh | OPS_SOURCE=1 sh          # macOS / Linux
$env:OPS_SOURCE=1; irm https://ops.vlerp.dev/install.ps1 | iex         # Windows
```
It clones this repo into `~/.ops/src` (`OPS_SRC` to change), runs `bun install`, puts an `ops` launcher in `~/.local/bin` and registers the MCP server. `ops update` fast-forwards the checkout. Working in a clone of your own:
```
bun src/ops.ts help     # run
bun test                # tests
bun run build           # single-file binaries + SHA256SUMS into dist/
```

## Layout
- `src/ops.ts`: the CLI. Store at `~/.ops/ops.db` (override with `OPS_DB`), SQLite in WAL mode with a busy timeout. `ops mcp` is the stdio MCP server; each session is named after its folder (or `OPS_TAB`).
- `test/`: tests (`bun test`).
- `scripts/build.ts`: cross-compiled binaries for windows-x64, darwin-arm64, darwin-x64, linux-x64.
- `scripts/site.ts`, `sites/ops-site/`: the ops.vlerp.dev Worker (page, llms.txt, installers, binaries).
- `src/code.ts`: the code index and search. Store at `~/.ops/code.db` (override with `OPS_CODE_DB`); tree-sitter grammars are embedded in the binary.
