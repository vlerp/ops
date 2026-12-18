// Generate sites/ops-site/public from dist/ and sites/ops-site/static: page, llms.txt, installers, SHA256SUMS, binary parts.
import { mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, copyFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
const site = join(root, "sites", "ops-site");
const pub = join(site, "public");
const PART = 20 * 1024 * 1024;
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as any).version;

rmSync(pub, { recursive: true, force: true });
mkdirSync(join(pub, "dl", "parts"), { recursive: true });
for (const f of ["install.sh", "install.ps1"]) copyFileSync(join(site, "static", f), join(pub, f));
const sumsText = readFileSync(join(dist, "SHA256SUMS"), "utf8");
writeFileSync(join(pub, "SHA256SUMS"), sumsText);
writeFileSync(join(pub, "VERSION"), readFileSync(join(root, "src", "ops.ts"), "utf8").match(/const VERSION = "([^"]+)"/)![1] + "\n");
const sums = Object.fromEntries(sumsText.trim().split("\n").map((l) => { const [h, f] = l.split(/\s+/); return [f, h]; }));

const manifest: Record<string, { size: number; sha256: string; parts: string[] }> = {};
for (const f of readdirSync(dist).filter((f) => f.startsWith("ops-")).sort()) {
  const buf = readFileSync(join(dist, f));
  const parts: string[] = [];
  for (let i = 0, n = 0; i < buf.length; i += PART, n++) {
    const name = `${f}.part${String(n).padStart(2, "0")}`;
    writeFileSync(join(pub, "dl", "parts", name), buf.subarray(i, i + PART));
    parts.push(name);
  }
  manifest[f] = { size: buf.length, sha256: sums[f], parts };
}
writeFileSync(join(pub, "dl", "manifest.json"), JSON.stringify(manifest, null, 2));

const SH = "curl -fsSL https://ops.vlerp.dev/install.sh | sh";
const PS = "irm https://ops.vlerp.dev/install.ps1 | iex";
const SH_SRC = "curl -fsSL https://ops.vlerp.dev/install.sh | OPS_SOURCE=1 sh";
const PS_SRC = "$env:OPS_SOURCE=1; irm https://ops.vlerp.dev/install.ps1 | iex";
const mb = (n: number) => (n / 1048576).toFixed(1) + " MiB";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// One source for the reference, used by both the page and llms.txt.
type Cmd = { usage: string; what: string; example?: string };
const TOOLS: [string, string][] = [
  ["context", "what this session should know now: its state, unread messages, its asks, the other sessions"],
  ["whoami / rename", "this session's name and the other live sessions; pick a clearer name"],
  ["state_set / state_get", "say what this session is doing; see what the others are doing"],
  ["send / inbox", "a pointer plus one line to another session; read what came in"],
  ["watch", "wait until a message, an answer or an event arrives, instead of polling; with background: true it returns a line Claude runs in the background, so the session keeps working and wakes when something arrives"],
  ["status", "one view of everything: live sessions and their tasks, other machines' sessions, open asks, recent events, peers"],
  ["ask / asks / answer", "questions and approvals for you; you answer by replying in whichever session you are typing in"],
  ["mem_get / mem_set", "shared facts every session reads"],
  ["event / events", "landings, deploys, gate results"],
  ["open", "start another Claude Code session, named, with a first prompt: a tab in the app you work in, a tmux window, or a terminal tab"],
  ["up / ps / down", "start, check and stop the project's services listed in ops.json"],
  ["model", "run a local model on a prompt file; returns the output path"],
  ["sync", "sync with the other machines now"],
  ["find_symbol", "where a function, class, method, type or constant is defined: file and line range, whether it is exported, how many files use it"],
  ["who_calls", "every call site of a function or Owner.method, grouped by file, with the calling function and how the file imports it"],
  ["explain_module", "a file's summary, exports, top-level definitions with line ranges, imports and importers; or a folder's files with one-line summaries"],
  ["search_concept", "code by what it does, in plain words (a local embedding model if you run one, else names and header comments)"],
  ["recent_changes", "recent commits touching a file or folder, with the changed line ranges"],
  ["grep", "ripgrep over the project, respecting .gitignore, grouped per file and capped"],
  ["files", "the project's files grouped by folder, instead of find or ls -R"],
];
const GROUPS: { title: string; cmds: Cmd[] }[] = [
  { title: "Setup", cmds: [
    { usage: "ops mcp install [--scope user|project]", what: "Registers ops as an MCP server with Claude Code (claude mcp add) and adds the prompt and stop hooks to your Claude Code settings, leaving the rest alone. The installers do this for you when claude is on the PATH.", example: "ops mcp install" },
    { usage: "ops machine init [--name N] [--role pc|mac|laptop]", what: "Records this machine's name, OS, role and projects folder in ~/.ops/machine.json. Rerunning keeps the file.", example: "ops machine init --role laptop" },
    { usage: "ops update [--check]  /  ops uninstall [--purge]  /  ops version", what: "update downloads the published build for this OS, checks its SHA-256 and replaces the running binary. uninstall removes the MCP registration, the hooks and serve autostart; --purge also deletes ~/.ops.", example: "ops update" },
    { usage: "ops init <slug> / ops start <slug>", what: "Creates a project with defaults: folder, git repo, .gitignore, ops.json, a CLAUDE.md that tells Claude how to coordinate, and a SessionStart hook that runs ops context. Never overwrites a file. start runs init the first time, then shows the handoff, open asks and task.", example: "ops start tram-game" },
  ]},
  { title: "Sessions", cmds: [
    { usage: 'ops state set "<task>" [--blocked-on X]  /  ops state get [name | --all]', what: "What a session is doing, or what all of them are doing.", example: "ops state get --all" },
    { usage: "ops send <session[@machine]> <handoff|request|verdict|note> <ref | -> [body]", what: "A short message to another session, on this machine or another (reviewer@laptop). ref is a pointer: a file, a commit, a URL. Pointers, not logs.", example: 'ops send reviewer request shots/tram.png "gate passed"' },
    { usage: "ops inbox [--since ID] [--peek]", what: "Unread messages; marks them read unless --peek." },
    { usage: "ops watch [--timeout S] [--events]", what: "Blocks until a message, an answer to one of my asks, or (with --events) an event arrives. Exits 2 on timeout." },
    { usage: 'ops open <name> [--project slug | --in dir] [--print | --window] ["first prompt"]', what: "Starts claude as session <name>. Inside tmux: a new tmux window. Inside an app that announces itself and isn't a plain terminal: prints the line for Claude to run in a tab it opens with that app's own tool (--print always does this; --window opens an OS terminal anyway). Otherwise a Windows Terminal tab, a Terminal or iTerm window, or your Linux terminal. --dry-run shows what it would run.", example: 'ops open reviewer "review the tram fix"' },
    { usage: "ops context", what: "Everything a session needs, in at most 150 lines. The SessionStart hook and the context tool run it." },
    { usage: "ops status", what: "Live sessions with their tasks and unread counts, sessions on other machines, open asks, recent events, peers and whether serve is running." },
    { usage: "ops --as <session> <command>", what: "Runs any command as the named session, for scripts and background watches." },
  ]},
  { title: "Asks", cmds: [
    { usage: "ops asks [--all]  /  ops answer <id> \"<answer>\"", what: "Open questions, and closing one from a plain shell. Usually you just answer in a Claude Code session instead.", example: "ops answer 1 yes" },
    { usage: 'ops ask "<question>"', what: "File a question (sessions do this through the ask tool)." },
    { usage: "ops hook prompt  /  ops hook stop", what: "The hooks ops mcp install adds. When you type in any session, new asks, answers and messages for it are added to its context. When a session would stop while something has arrived for it, it carries on and handles that first. New asks also raise a desktop notification (OPS_NOTIFY=0 turns that off)." },
  ]},
  { title: "Shared", cmds: [
    { usage: "ops mem get [key]  /  ops mem set <key> <value>", what: "Shared facts every session reads. The value can come from stdin.", example: "ops mem set router.port 5170" },
    { usage: "ops event <kind> [ref]  /  ops events [--since ID]", what: "A shared feed of what happened.", example: "ops event landed tram-fix" },
  ]},
  { title: "Projects", cmds: [
    { usage: "ops up [slug] [--only name]  /  ops ps  /  ops down", what: 'Starts the services in ops.json ("services": [{"name", "cmd", "cwd", "port"}]) in the background, logs to ~/.ops/logs, and stops only what it started.', example: "ops up" },
    { usage: "ops model <name> <prompt-file>", what: "Sends the prompt to an OpenAI-compatible endpoint (OPS_MODEL_URL, or mem model.url, default a local Ollama) and prints the path of the output file." },
  ]},
  { title: "Code", cmds: [
    { usage: "ops code find <name> [--kind K]  /  ops code calls <name | Owner.method>", what: "Definitions and call sites from the index, as file:line ranges. --scope worktree (default), repo (every worktree of the repo) or all (every indexed repo).", example: "ops code calls Calc.total" },
    { usage: "ops code explain <file | folder>  /  ops code search \"<concept>\"  /  ops code changes <path>", what: "A module's outline and importers; code found by meaning; recent commits with changed line ranges." },
    { usage: "ops code grep <pattern> [path] [--glob G] [-F] [-i] [-C N]  /  ops code files [glob]", what: "ripgrep (the one on the PATH, or the copy inside Claude Code, else git grep) with output grouped per file and capped; file lists grouped by folder." },
    { usage: "ops code index [--changed] [--embed]  /  ops code hooks install | uninstall | status  /  ops code status | gc", what: "Queries keep the index current on their own. hooks install adds git hooks that reindex in the background after a commit, merge, rebase or branch switch, chaining any hook already there. gc drops worktrees that are gone." },
  ]},
  { title: "Machines", cmds: [
    { usage: "ops serve [--port 5299] [--host H]  /  ops serve install | uninstall", what: "Serves this machine's store to its peers and pulls from them every 5 seconds. Requests are signed with the fleet secret and bodies are encrypted with it, and only rows changed since the last sync travel. A session starts serve by itself when peers exist; serve install makes it start at login instead." },
    { usage: "ops peer add <host[:port]>  /  ops peer list | rm  /  ops peer secret [value]", what: "Names the other machines. All machines in a fleet share one secret: print it on one, set it on the others.", example: "ops peer add asimov.local" },
    { usage: "ops sync [--full]  /  ops join <shared-folder>", what: "Syncs once (--full resends everything) with the peers, or through a folder every machine can reach (a synced drive) when they cannot reach each other directly." },
  ]},
];

// A real run of two sessions through the MCP server and the prompt hook, in a scratch store. The lines between you and Claude are the script; every tool call and its output is real.
const DEMO = `[session 1] whoami()
  you are tram-game (cwd ~/projects/tram-game)
  other session: tram-game-2 in ~/projects/tram-game
[session 2] whoami()
  you are tram-game-2 (cwd ~/projects/tram-game)
  other session: tram-game in ~/projects/tram-game
[session 2] rename(name: "reviewer")
  you are now reviewer
[session 1] state_set(task: "fix tram pathing", blocked_on: "review")
  state tram-game: fix tram pathing (blocked on review)
[session 1] send(to: "reviewer", kind: "request", ref: "shots/tram.png", body: "gate passed; please rule")
  sent #1 to reviewer
[reviewer] inbox()
  #1 tram-game request shots/tram.png: gate passed; please rule
[reviewer] send(to: "tram-game", kind: "verdict", body: "PASS")
  sent #2 to tram-game
[session 1] watch(timeout_s: 60)
  message #2 reviewer verdict: PASS
[session 1] ask(question: "merge the tram fix to main?")
  ask #1 open
[you, typing in the reviewer session] anything waiting on me?
[ops adds to reviewer's context]
  ops: open asks for the user. Tell them about these. If the user answers one, call the ops answer tool with their words.
  #1 from tram-game: merge the tram fix to main?
[reviewer, to you] tram-game asks: merge the tram fix to main?
[you] yes, merge it
[reviewer] answer(id: 1, answer: "yes, merge it")
  ask #1 closed
[session 1] watch(timeout_s: 60)
  answer #1 merge the tram fix to main? => yes, merge it
[session 1] event(kind: "landed", ref: "tram-fix")
  event #1 landed`;

const llms = `# ops

> ops lets the Claude Code sessions on your machines work together: what each one is doing, short messages between them, questions for the user, shared memory, and starting new sessions. It also gives Claude a code index and compact search, so it reads line ranges instead of whole files. Claude uses it through MCP tools, so it works wherever Claude Code runs: terminal managers, agent apps, tmux, an IDE, or plain terminal windows. ops needs no integration with any of them. The user never types ops commands; they talk to Claude. Version ${version}.

## If a user asked you to set up ops
1. Run the install line for this OS (below). It installs ops, registers the ops MCP server for every Claude Code session, and adds two hooks: one shows open asks to whichever session the user types in, one keeps a session going when a message or answer arrives for it.
2. If claude was not on the PATH, run: ops mcp install
3. Tell the user to start new Claude Code sessions (or restart open ones) to get the ops tools. Nothing else to configure.
4. For several machines, see "Several machines": ops serve, ops peer add, and one shared ops peer secret.

## Where it runs
- Any app that runs Claude Code with the user's settings: every Claude Code session there is an ops session, with no integration.
- Starting a session: if the app gives Claude its own tool for opening terminal tabs, Claude calls open with print: true and runs the returned line in a tab from that tool. ops also notices when it runs inside an app it doesn't drive (from TERM_PROGRAM) and says so.
- tmux: open makes a new tmux window.
- Plain terminals and IDEs: open makes a Windows Terminal tab, a Terminal or iTerm window, or a Linux terminal window.

## Install (no clone needed)
- macOS / Linux: ${SH}
- Windows (PowerShell): ${PS}
The installer checks the SHA-256 against https://ops.vlerp.dev/SHA256SUMS, installs ops to ~/.local/bin, and runs ops mcp install when claude is on the PATH, so every new Claude Code session gets the ops tools and the asks hook. Set OPS_NO_MCP=1 to skip that.

### From source (to read or change how ops works)
Needs git and Bun. The same installer with OPS_SOURCE=1 clones https://github.com/vlerp/ops into ~/.ops/src (OPS_SRC to change), runs bun install, and puts an ops launcher in ~/.local/bin that runs src/ops.ts with Bun. Edits there take effect in new sessions; ops update fast-forwards the checkout.
- macOS / Linux: ${SH_SRC}
- Windows (PowerShell): ${PS_SRC}

## Questions for the user
A session calls ask, and the user gets a desktop notification. When the user next types in any session, the prompt hook adds the open ask to that session's context; Claude mentions it, and when the user answers in their own words, Claude calls answer with them. The asking session's watch wakes with the answer. A session never answers an ask on its own judgment.
Binaries: https://ops.vlerp.dev/dl/<file>, where <file> is one of: ${Object.keys(manifest).join(", ")}.
Source: https://github.com/vlerp/ops

## How sessions are named
Each Claude Code session starts its own ops MCP server. It takes the project folder's name (tram-game), or tram-game-2 when another live session has it, or OPS_TAB when set. A session can rename itself. Other sessions send to that name.

## MCP tools (what Claude calls)
${TOOLS.map(([t, w]) => `- ${t}: ${w}`).join("\n")}

## In practice
\`\`\`
${DEMO}
\`\`\`

## Finding your way around code
The ops tools include a code index, so Claude spends its context on the lines that matter instead of whole files and directory listings. find_symbol, who_calls and explain_module answer from an index of every git worktree Claude works in: TypeScript and JavaScript definitions, calls and imports (parsed with tree-sitter, built into the binary) and Markdown headings, at the committed HEAD. Files are keyed by content hash, so worktrees of one repo share the work. grep and files cover every other language and uncommitted edits. Each answer is file:line ranges capped at about 6 KB; Claude then reads only those ranges. The index lives in ~/.ops/code.db, one per machine, and is not synced. search_concept uses embeddings when an Ollama-compatible server has the embedding model (OPS_EMBED_URL, OPS_EMBED_MODEL), and matches names and header comments otherwise.

## Several machines
Each machine keeps its own SQLite store (WAL, busy timeout), which many local sessions read and write at once. Stores are never shared over a network drive. Machines replicate instead: ops peer add the others and give them one fleet secret; sessions start ops serve by themselves (or ops serve install). Requests are signed and bodies encrypted with the secret, and each sync sends only rows changed since the last one. Address a session on another machine as name@machine. Messages, asks and events carry a global id, so merging is a union with no conflicts. State and memory keys keep the newest write. A closed ask stays closed.

## CLI
${GROUPS.map((g) => `### ${g.title}\n` + g.cmds.map((c) => `- ${c.usage}\n  ${c.what}${c.example ? `\n  e.g. ${c.example}` : ""}`).join("\n")).join("\n\n")}

## Environment
- OPS_TAB: a session name to use instead of the folder name.
- OPS_DB: store path (default ~/.ops/ops.db).
- OPS_ROOT: projects folder (default ~/projects, or root in machine.json).
- OPS_MODEL_URL: endpoint for ops model.
- OPS_CODE_DB: code index path (default ~/.ops/code.db).
- OPS_EMBED_URL / OPS_EMBED_MODEL: embedding server for search_concept (default http://127.0.0.1:11434, qwen3-embedding:0.6b); OPS_EMBED=0 turns embeddings off.
- OPS_SUM_MODEL: a local chat model that writes one-line file summaries during ops code index --embed (off by default).
- OPS_CODE_HOOK=0: the git hooks skip reindexing.
- OPS_NOTIFY=0: no desktop notifications for new asks (or notify: "off" in machine.json; notifyUrl there posts them to a webhook).

## Rules
- A session writes only its own state and its own messages.
- Messages carry pointers, not logs or diffs.
- Anything that needs the user goes to ask; approvals never travel as messages, and only the user's own words close an ask.
`;
writeFileSync(join(pub, "llms.txt"), llms);

const cmdHtml = GROUPS.map((g) => `<h3>${esc(g.title)}</h3>
<dl>
${g.cmds.map((c) => `<dt><code>${esc(c.usage)}</code></dt><dd>${esc(c.what)}${c.example ? `<pre class="ex">$ ${esc(c.example)}</pre>` : ""}</dd>`).join("\n")}
</dl>`).join("\n");
const toolsHtml = TOOLS.map(([t, w]) => `<tr><td><code>${esc(t)}</code></td><td>${esc(w)}</td></tr>`).join("\n");
const demoHtml = esc(DEMO).split("\n").map((l) =>
  l.startsWith("[") ? `<span class="cmd">${l.replace(/^(\[[^\]]+\])/, '<span class="cm">$1</span>')}</span>` : l).join("\n");
const rows = Object.entries(manifest).map(([f, e]) => `<tr><td><code>${f}</code></td><td>${mb(e.size)}</td><td><code class="hash">${e.sha256}</code></td></tr>`).join("\n");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ops</title>
<meta name="description" content="ops: lets Claude Code sessions work together, on one machine or several.">
<style>
:root { --bg:#fbfaf7; --fg:#1d1c1a; --muted:#6b6862; --line:#e4e1da; --code:#f1eee7; --accent:#b4532a; }
@media (prefers-color-scheme: dark) { :root { --bg:#151413; --fg:#ecebe8; --muted:#a29f99; --line:#2c2a27; --code:#1f1e1c; --accent:#e08a5e; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 800px; margin: 0 auto; padding: 56px 24px 80px; }
h1 { font-size: 40px; letter-spacing: -0.02em; margin: 0 0 4px; }
h1 span { color: var(--accent); }
.lede { color: var(--muted); font-size: 18px; margin: 0 0 24px; }
nav { font-size: 14px; color: var(--muted); margin-bottom: 32px; }
nav a { color: var(--fg); text-decoration: none; border-bottom: 1px solid var(--line); margin-right: 14px; }
h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); margin: 52px 0 12px; font-weight: 600; }
h3 { font-size: 17px; margin: 28px 0 8px; }
code, pre { font: 14px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
pre { background: var(--code); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; overflow-x: auto; margin: 6px 0 16px; }
pre.ex { padding: 6px 12px; margin: 6px 0 0; font-size: 13px; }
pre.session { font-size: 13px; }
.cm { color: var(--accent); }
.cmd { font-weight: 600; }
dl { margin: 0; } dt { margin-top: 14px; } dd { margin: 4px 0 0 0; color: var(--fg); }
dt code { background: var(--code); padding: 2px 6px; border-radius: 4px; }
.label { font-size: 14px; color: var(--muted); }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
td, th { text-align: left; padding: 8px 10px 8px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
td:first-child { white-space: nowrap; }
.hash { word-break: break-all; font-size: 12px; color: var(--muted); }
ul { padding-left: 20px; } li { margin: 4px 0; }
.note { border-left: 3px solid var(--accent); padding: 2px 0 2px 14px; }
footer { margin-top: 56px; color: var(--muted); font-size: 13px; }
</style>
</head>
<body>
<main>
<h1>ops<span>.</span></h1>
<p class="lede">Lets the Claude Code sessions on your machines work together: what each one is doing, short messages between them, questions for you, shared memory, and new sessions on demand. Plus a code index so Claude reads the lines it needs, not whole files.</p>
<nav><a href="#install">Get started</a><a href="#where">Where it runs</a><a href="#how">How it works</a><a href="#practice">In practice</a><a href="#code">Code</a><a href="#tools">Tools</a><a href="#machines">Several machines</a><a href="#cli">CLI</a><a href="#downloads">Downloads</a><a href="https://github.com/vlerp/ops">GitHub</a></nav>

<h2 id="install">Get started</h2>
<p>Install Claude Code, then tell Claude:</p>
<pre>Set up ops from ops.vlerp.dev</pre>
<p>Claude reads the setup steps from this site and installs it. Then start new sessions and talk to Claude as usual. You don't learn any ops commands. Or run the installer yourself:</p>
<div class="label">macOS and Linux</div>
<pre>${esc(SH)}</pre>
<div class="label">Windows (PowerShell)</div>
<pre>${esc(PS)}</pre>
<p class="label">The installer checks the binary's SHA-256 against the table below, puts <code>ops</code> in <code>~/.local/bin</code>, and runs <code>ops mcp install</code> when <code>claude</code> is on your PATH. That registers the tools for every Claude Code session and adds two hooks so questions reach you and sessions pick up what arrives for them. Sessions already open need a restart.</p>
<div class="label">From source, to read or change how ops works (needs git and Bun)</div>
<pre>${esc(SH_SRC)}</pre>
<pre>${esc(PS_SRC)}</pre>
<p class="label">This clones <a href="https://github.com/vlerp/ops">github.com/vlerp/ops</a> into <code>~/.ops/src</code> and puts an <code>ops</code> launcher in <code>~/.local/bin</code> that runs it with Bun. Your edits take effect in new sessions, and <code>ops update</code> pulls new commits.</p>

<h2 id="where">Where it runs</h2>
<p>Anywhere Claude Code runs. ops isn't a terminal app, and you don't need one.</p>
<table>
<tr><td>Terminal managers and agent apps</td><td>Every Claude Code session they run is an ops session, with no setup in the app. If the app gives Claude a tool for opening tabs, new sessions open as tabs there.</td></tr>
<tr><td>tmux</td><td>New sessions open as tmux windows.</td></tr>
<tr><td>Any terminal or IDE</td><td>New sessions open as a Windows Terminal tab, a Terminal or iTerm window, or your Linux terminal.</td></tr>
</table>

<h2 id="how">How it works</h2>
<p class="note">You don't type ops commands. Claude does, through MCP tools. ops doesn't care where Claude Code runs: plain terminal windows, tmux, an IDE, or a terminal manager. If a Claude Code session is running, it's part of ops.</p>
<ul>
<li>Each session gets a name from its project folder: <code>tram-game</code>, then <code>tram-game-2</code> for the next one there. A session can rename itself (<code>reviewer</code>), and others send to that name.</li>
<li>The tool instructions tell Claude when to use them: report its task when starting, send pointers instead of logs, <code>watch</code> instead of polling, and send anything that needs you to <code>ask</code>.</li>
<li>When a session needs you, it files an ask and you get a desktop notification. The next time you type in any session, Claude there tells you about it. Answer in plain words and the waiting session wakes with your answer.</li>
<li>Want another session? Ask Claude for one ("start a reviewer for this branch"). It opens one already named, with its first prompt.</li>
</ul>

<h2 id="practice">In practice</h2>
<p>Two Claude Code sessions in the same project, as Claude sees them. You answer the merge question by replying in the reviewer session. Every tool call and its output is from a real run against a scratch store; the lines between you and Claude show what you'd type and see. The names are examples.</p>
<pre class="session">${demoHtml}</pre>
<p>No logs pasted between sessions. The first session pointed at a screenshot and waited without polling. The reviewer answered in one word. The merge question reached you in the session you happened to be typing in, and your plain-words answer woke the waiting session.</p>

<h2 id="code">Code</h2>
<p>Most of a session's context goes to finding code: listing folders, grepping, reading whole files to find one function. The ops tools answer those questions directly, in file:line ranges, and Claude reads only those lines.</p>
<pre class="session"><span class="cmd"><span class="cm">[claude]</span> find_symbol(name: "total")</span>
  src/math.ts:6-6  method Calc.total (exported)  refs in 2 files — math helpers
<span class="cmd"><span class="cm">[claude]</span> who_calls(symbol: "add")</span>
  defined: src/math.ts:2
  2 call sites in 2 files (worktree scope; name match, no types)
  src/main.ts [import ./math]: run@3
  src/math.ts [local def]: Calc.total@6
<span class="cmd"><span class="cm">[claude]</span> grep(pattern: "needle", glob: "*.ts")</span>
  1 matches in 1 files
  src/wip.ts
    2: const needle = 1;</pre>
<ul>
<li>The index covers every git worktree Claude works in: TypeScript and JavaScript definitions, calls and imports, parsed with tree-sitter built into ops, plus Markdown headings. It follows the committed HEAD and refreshes itself on each query. <code>ops code hooks install</code> also refreshes it in the background after commits, merges and branch switches.</li>
<li>Files are keyed by content hash, so several worktrees of one repo share the work. <code>--scope repo</code> searches all of them at once.</li>
<li><code>grep</code> and <code>files</code> cover every other language and uncommitted edits. They use ripgrep: the one on your PATH, or the copy that comes with Claude Code.</li>
<li><code>search_concept</code> finds code by meaning when a local embedding model is running (any Ollama-compatible server), and falls back to names and header comments.</li>
<li>Answers are capped at about 6 KB. The index stays on the machine in <code>~/.ops/code.db</code>.</li>
</ul>

<h2 id="tools">MCP tools</h2>
<table>
${toolsHtml}
</table>

<h2 id="machines">Several machines</h2>
<p>Each machine keeps its own SQLite store in WAL mode with a busy timeout, which lets every session on that machine read and write at once. ops never puts a store on a network drive, because SQLite locking breaks there. Machines copy rows to each other instead:</p>
<pre>ops peer add asimov.local     # name the other machines; serve starts on :5299 by itself
ops peer secret               # print on one machine, set on the others: ops peer secret &lt;value&gt;</pre>
<ul>
<li>Messages, asks and events each carry a global id, so merging two stores means taking the union. Nothing conflicts. A message sent on one machine reaches a session on another within seconds, and <code>watch</code> wakes for it.</li>
<li>Session state and memory keys keep the newest write. A closed ask stays closed.</li>
<li>Requests are signed and bodies encrypted with the fleet secret. Each sync sends only what changed since the last one.</li>
<li>Send to a session on another machine as <code>reviewer@laptop</code>.</li>
<li>Machines that can't reach each other directly can sync through a shared folder with <code>ops join &lt;folder&gt;</code>.</li>
</ul>

<h2 id="cli">CLI</h2>
<p class="label">You won't need these. They're the same operations as the tools, for scripts and debugging.</p>
${cmdHtml}

<h3>Environment</h3>
<dl>
<dt><code>OPS_TAB</code></dt><dd>A session name to use instead of the folder name.</dd>
<dt><code>OPS_DB</code></dt><dd>Store path, default <code>~/.ops/ops.db</code>.</dd>
<dt><code>OPS_ROOT</code></dt><dd>Projects folder, default <code>~/projects</code> or the root in machine.json.</dd>
<dt><code>OPS_MODEL_URL</code></dt><dd>Endpoint for <code>ops model</code>.</dd>
<dt><code>OPS_CODE_DB</code></dt><dd>Code index path, default <code>~/.ops/code.db</code>.</dd>
<dt><code>OPS_EMBED_URL</code>, <code>OPS_EMBED_MODEL</code>, <code>OPS_EMBED=0</code></dt><dd>Embedding server and model for <code>search_concept</code> (default a local Ollama with qwen3-embedding:0.6b); <code>OPS_EMBED=0</code> turns embeddings off.</dd>
<dt><code>OPS_SUM_MODEL</code></dt><dd>A local chat model that writes one-line file summaries during <code>ops code index --embed</code>. Off by default.</dd>
<dt><code>OPS_CODE_HOOK=0</code></dt><dd>The git hooks skip reindexing.</dd>
<dt><code>OPS_NOTIFY=0</code></dt><dd>No desktop notifications for new asks.</dd>
</dl>

<h3>Rules</h3>
<ul>
<li>A session writes only its own state and its own messages.</li>
<li>Messages carry pointers, not logs or diffs.</li>
<li>Anything that needs you goes to <code>ask</code>. Approvals never travel as messages, and only your own words close an ask.</li>
</ul>

<h2 id="downloads">Downloads &middot; v${version}</h2>
<table>
<tr><th>File</th><th>Size</th><th>SHA-256</th></tr>
${rows}
</table>
<p class="label">Fetch any file at <code>/dl/&lt;file&gt;</code>; the full list is in <code>/SHA256SUMS</code>. For agents: <code>/llms.txt</code>.</p>

<footer>ops ${version} · <a href="https://github.com/vlerp/ops">github.com/vlerp/ops</a></footer>
</main>
</body>
</html>
`;
writeFileSync(join(pub, "index.html"), html);
const count = readdirSync(join(pub, "dl", "parts")).length;
console.log(`site: public/ written, ${Object.keys(manifest).length} binaries in ${count} parts`);
