# ops

A small command-line tool that lets several Claude Code sessions, one per terminal tab, coordinate through one local SQLite store per machine: each tab's state, short messages between tabs, questions for the user, and shared memory.

Install, the full command reference and a worked example: https://ops.vlerp.dev (for agents: https://ops.vlerp.dev/llms.txt).

## Install
- macOS / Linux: `curl -fsSL https://ops.vlerp.dev/install.sh | sh`
- Windows (PowerShell): `irm https://ops.vlerp.dev/install.ps1 | iex`

Each installer checks the binary's SHA-256 against `SHA256SUMS` and installs to `~/.local/bin`.

## From source
Needs [Bun](https://bun.sh).
```
bun src/ops.ts help     # run
bun test                # tests
bun run build           # single-file binaries + SHA256SUMS into dist/
```

## Layout
- `src/ops.ts`: the CLI. Store at `~/.ops/ops.db` (override with `OPS_DB`), SQLite in WAL mode with a busy timeout. Tab identity from `OPS_TAB`.
- `test/`: tests (`bun test`).
- `scripts/build.ts`: cross-compiled binaries for windows-x64, darwin-arm64, darwin-x64, linux-x64.
- `scripts/site.ts`, `sites/ops-site/`: the ops.vlerp.dev Worker (page, llms.txt, installers, binaries).
