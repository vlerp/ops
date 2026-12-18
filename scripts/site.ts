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
const mb = (n: number) => (n / 1048576).toFixed(1) + " MiB";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// One source for the command reference, used by both the page and llms.txt.
type Cmd = { usage: string; what: string; example?: string };
const GROUPS: { title: string; cmds: Cmd[] }[] = [
  { title: "Setup", cmds: [
    { usage: "ops machine init [--name N] [--role pc|mac|laptop]", what: "Records this machine's name, OS, role and a fleet id in ~/.ops/machine.json. Sends nothing anywhere. Rerunning keeps the existing file.", example: "ops machine init --role laptop" },
    { usage: "ops start <slug>", what: "Opens a project. The first time, runs ops init with defaults. Then points at the handoff file, counts open asks, and shows this tab's task.", example: "ops start my-game" },
    { usage: "ops init <slug>", what: "Creates the project folder and git repo (branch main), .gitignore, ops.json with the project defaults, a short CLAUDE.md, a SessionStart hook that runs ops context, and an export folder. Idempotent; never overwrites a file that exists.", example: "ops init my-game" },
  ]},
  { title: "State", cmds: [
    { usage: 'ops state set "<task>" [--blocked-on X] [--area A]', what: "Says what this tab is doing. Each tab writes only its own row.", example: 'ops state set "fix tram pathing" --blocked-on "review"' },
    { usage: "ops state get [tab | --all]", what: "Shows this tab's state, another tab's, or every tab's.", example: "ops state get --all" },
  ]},
  { title: "Messages", cmds: [
    { usage: "ops send <tab> <kind> <ref | -> [body]", what: "Sends a short message to another tab. Kind is handoff, request, verdict or note. ref is a pointer (a file path, a commit, a URL); use - for none. Pointers, not logs or diffs.", example: "ops send producer request shots/tram.png \"gate passed\"" },
    { usage: "ops inbox [--since ID] [--peek]", what: "Prints unread messages and marks them read. --since ID returns everything after an id; --peek leaves them unread.", example: "ops inbox" },
  ]},
  { title: "Asks (questions for the user)", cmds: [
    { usage: 'ops ask "<question>"', what: "Files a question only the user answers. Approvals never travel as messages between tabs.", example: 'ops ask "merge to main?"' },
    { usage: "ops asks [--all]", what: "Lists open asks (or all of them, with answers).", example: "ops asks" },
    { usage: 'ops answer <id> "<answer>"', what: "Closes an ask. Only the user (no OPS_TAB set) or the producer tab may answer.", example: "ops answer 3 yes" },
  ]},
  { title: "Memory", cmds: [
    { usage: "ops mem set <key> <value>", what: "Stores a shared fact every tab can read. The value can also come from stdin.", example: "ops mem set router.port 5170" },
    { usage: "ops mem get [key]", what: "Prints one value, or every key when no key is given.", example: "ops mem get router.port" },
  ]},
  { title: "Session", cmds: [
    { usage: "ops context", what: "What a new session needs, in at most 150 lines: handoff file, this tab's state, unread messages, its asks and their answers, and what other tabs are doing. ops init wires it to Claude Code's SessionStart hook.", example: "ops context" },
    { usage: "ops version / ops help", what: "Version and a one-screen summary." },
  ]},
];
const PLANNED: [string, string][] = [
  ["ops watch", "block until something new arrives for this tab, then exit, so a session wakes without polling"],
  ["ops event / ops events", "a shared feed of landings and gate results (PASS / FAIL)"],
  ["ops up", "start a project's local services (router, tunnel, status) outside any terminal manager"],
  ["ops model <name> <prompt-file>", "run a local model and print the path of its output"],
  ["ops join", "register the machine in a shared fleet and sync the store between machines"],
];

// A real session, three tabs on one machine; timestamps and local paths trimmed.
const SESSION = `# tab "lander"   (OPS_TAB=lander)
$ ops state set "land the tram fix" --blocked-on "producer verdict"
state lander: land the tram fix (blocked on producer verdict)
$ ops send producer request review/tram-fix.png "gate passed; please rule"
sent #1 to producer

# tab "producer"   (OPS_TAB=producer)
$ ops inbox
#1 lander request review/tram-fix.png: gate passed; please rule
$ ops send lander verdict - PASS
sent #2 to lander

# tab "lander"
$ ops ask "merge the tram fix to main?"
ask #1 open

# you, in any terminal (no OPS_TAB)
$ ops asks
#1 [open] lander: merge the tram fix to main?
$ ops answer 1 yes
ask #1 closed

# tab "lander", after /clear: the SessionStart hook prints
$ ops context
# ops context: lander
state: lander: land the tram fix [blocked on producer verdict]
## inbox (1 unread; ops inbox marks them read)
#2 producer verdict: PASS
## my asks (0 open)
#1 [closed] merge the tram fix to main? => yes`;

const llms = `# ops

> ops is a small command-line tool that lets several Claude Code sessions (one per terminal tab) coordinate through one local SQLite store per machine: each tab's state, short messages between tabs, questions for the user, and shared memory. Version ${version}.

## Install (no clone needed)
- macOS / Linux: ${SH}
  Installs to ~/.local/bin/ops after checking the SHA-256 against https://ops.vlerp.dev/SHA256SUMS.
- Windows (PowerShell): ${PS}
  Installs to ~\\.local\\bin\\ops.exe and adds that folder to the user PATH.
- Binaries: https://ops.vlerp.dev/dl/<file>, where <file> is one of: ${Object.keys(manifest).join(", ")}.

## First steps on a machine
1. ops machine init     records this machine's identity locally.
2. ops start <slug>      opens a project, creating its defaults the first time without asking anything.
3. In each terminal tab: set OPS_TAB to the tab's name, then run claude in the project folder. The SessionStart hook runs ops context.

## How tabs are created
ops does not open terminals or start Claude Code sessions. You open each tab yourself (any terminal), set OPS_TAB, and run claude. ops is the shared store those sessions read and write.

## Environment
- OPS_TAB: this tab's name. Commands that act as "me" require it. Leave it unset when acting as the user.
- OPS_DB: store path (default ~/.ops/ops.db). SQLite, WAL mode, busy timeout: many tabs can use it at once.
- OPS_ROOT: where projects live (default ~/bitbased).

## Commands
${GROUPS.map((g) => `### ${g.title}\n` + g.cmds.map((c) => `- ${c.usage}\n  ${c.what}${c.example ? `\n  e.g. ${c.example}` : ""}`).join("\n")).join("\n\n")}

## In practice
\`\`\`
${SESSION}
\`\`\`

## Rules
- A tab writes only its own state row and its own messages.
- Messages carry pointers, not logs or diffs.
- Anything that needs the user goes to ops ask; approvals never travel as messages.

## Not built yet
${PLANNED.map(([c, w]) => `- ${c}: ${w}`).join("\n")}
`;
writeFileSync(join(pub, "llms.txt"), llms);

const cmdHtml = GROUPS.map((g) => `<h3>${esc(g.title)}</h3>
<dl>
${g.cmds.map((c) => `<dt><code>${esc(c.usage)}</code></dt><dd>${esc(c.what)}${c.example ? `<pre class="ex">$ ${esc(c.example)}</pre>` : ""}</dd>`).join("\n")}
</dl>`).join("\n");
const sessionHtml = esc(SESSION).split("\n").map((l) =>
  l.startsWith("# tab") || l.startsWith("# you") ? `<span class="cm">${l}</span>` : l.startsWith("$ ") ? `<span class="cmd">${l}</span>` : l).join("\n");
const rows = Object.entries(manifest).map(([f, e]) => `<tr><td><code>${f}</code></td><td>${mb(e.size)}</td><td><code class="hash">${e.sha256}</code></td></tr>`).join("\n");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ops</title>
<meta name="description" content="ops: coordination for Claude Code sessions through one local store per machine.">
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
.hash { word-break: break-all; font-size: 12px; color: var(--muted); }
ul { padding-left: 20px; } li { margin: 4px 0; }
.note { border-left: 3px solid var(--accent); padding: 2px 0 2px 14px; }
footer { margin-top: 56px; color: var(--muted); font-size: 13px; }
</style>
</head>
<body>
<main>
<h1>ops<span>.</span></h1>
<p class="lede">One local store per machine so several Claude Code sessions, one per terminal tab, can share state, short messages, questions for the user and memory, without talking to each other in prose.</p>
<nav><a href="#install">Install</a><a href="#practice">In practice</a><a href="#commands">Commands</a><a href="#tabs">Tabs</a><a href="#next">Not built yet</a><a href="#downloads">Downloads</a></nav>

<h2 id="install">Install</h2>
<div class="label">macOS and Linux</div>
<pre>${esc(SH)}</pre>
<div class="label">Windows (PowerShell)</div>
<pre>${esc(PS)}</pre>
<p class="label">Each installer picks the binary for your system, checks its SHA-256 against the table below, and puts <code>ops</code> in <code>~/.local/bin</code>. Nothing to clone.</p>

<h2>Start</h2>
<pre>ops machine init
ops start &lt;slug&gt;</pre>
<p>Then, in each terminal tab: set <code>OPS_TAB</code> to the tab's name and run <code>claude</code> in the project folder. The SessionStart hook that <code>ops init</code> wrote runs <code>ops context</code>, so the session starts knowing its task, its messages and the answers to its questions.</p>

<h2 id="practice">In practice</h2>
<p>Three tabs on one machine: a lander that tests and merges, a producer that reviews, and you. Real output, with timestamps trimmed.</p>
<pre class="session">${sessionHtml}</pre>
<p>Nobody pasted a log into another session. The lander pointed at a screenshot, the producer answered with one word, the merge question went to you, and after <code>/clear</code> the lander picked up from the store instead of the transcript.</p>

<h2 id="commands">Commands</h2>
${cmdHtml}

<h3>Environment</h3>
<dl>
<dt><code>OPS_TAB</code></dt><dd>This tab's name. Commands that act as "me" need it; leave it unset to act as the user.</dd>
<dt><code>OPS_DB</code></dt><dd>Store path, default <code>~/.ops/ops.db</code>. SQLite in WAL mode with a busy timeout, so many tabs can write at once. No server.</dd>
<dt><code>OPS_ROOT</code></dt><dd>Where projects live, default <code>~/bitbased</code>.</dd>
</dl>

<h3>Rules it enforces</h3>
<ul>
<li>A tab writes only its own state row and its own messages.</li>
<li>Messages carry pointers, not logs or diffs.</li>
<li>Anything that needs the user goes to <code>ops ask</code>; approvals never travel as messages.</li>
</ul>

<h2 id="tabs">Can it open tabs?</h2>
<p class="note">No. ops does not open terminals or start Claude Code sessions, and it does not drive any terminal manager. You open each tab yourself, in whatever terminal you use, set <code>OPS_TAB</code>, and run <code>claude</code>. ops is the shared store those sessions read and write.</p>

<h2 id="next">Not built yet</h2>
<ul>
${PLANNED.map(([c, w]) => `<li><code>${esc(c)}</code>: ${esc(w)}.</li>`).join("\n")}
</ul>

<h2 id="downloads">Downloads &middot; v${version}</h2>
<table>
<tr><th>File</th><th>Size</th><th>SHA-256</th></tr>
${rows}
</table>
<p class="label">Fetch any file at <code>/dl/&lt;file&gt;</code>; the full list is in <code>/SHA256SUMS</code>. For agents: <code>/llms.txt</code>.</p>

<footer>ops ${version}</footer>
</main>
</body>
</html>
`;
writeFileSync(join(pub, "index.html"), html);
const count = readdirSync(join(pub, "dl", "parts")).length;
console.log(`site: public/ written, ${Object.keys(manifest).length} binaries in ${count} parts`);
