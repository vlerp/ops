#!/usr/bin/env bun
// ops: coordination for Claude Code sessions through one local store per machine.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, openSync, appendFileSync, rmSync, renameSync, chmodSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { homedir, hostname, platform } from "node:os";
import { join, dirname, resolve, basename } from "node:path";
import { cmdCode, isCodeError } from "./code.ts";
import { randomUUID, timingSafeEqual, createHmac, createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const OPS_DIR = resolve(dirname(import.meta.path), "..");
const DB_PATH = process.env.OPS_DB || join(homedir(), ".ops", "ops.db");
// A source checkout has package.json beside src/; a compiled binary does not.
const FROM_SOURCE = existsSync(join(OPS_DIR, "package.json"));
const MACHINE_FILE = process.env.OPS_MACHINE_FILE || (FROM_SOURCE ? join(OPS_DIR, "machine.json") : join(homedir(), ".ops", "machine.json"));
const ROOT = process.env.OPS_ROOT || machineInfo()?.root || join(homedir(), "projects");
function machineInfo(): any {
  try { return JSON.parse(readFileSync(MACHINE_FILE, "utf8")); } catch { return null; }
}
function saveMachine(m: any) {
  mkdirSync(dirname(MACHINE_FILE), { recursive: true });
  writeFileSync(MACHINE_FILE, JSON.stringify(m, null, 2) + "\n");
}
const VERSION = "0.6.0";
const HOME_OPS = dirname(DB_PATH);
const KINDS = ["handoff", "request", "verdict", "note"];

// In MCP mode errors go back to the caller instead of ending the process.
let MCP = false;
class OpsError extends Error {}
function die(msg: string, code = 1): never {
  if (MCP) throw new OpsError(msg);
  console.error(`ops: ${msg}`);
  process.exit(code);
}

// The session name the MCP server picked or was given; it wins over OPS_TAB.
let TAB_OVERRIDE: string | undefined;
const envTab = () => TAB_OVERRIDE || process.env.OPS_TAB?.trim() || undefined;

// Who "me" is: the MCP session name, else OPS_TAB (ops open sets it), else the git repo or folder name.
function me(): string {
  const t = envTab();
  if (t) return t;
  const g = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const top = g.status === 0 ? g.stdout.trim() : process.cwd();
  return basename(top).toLowerCase() || "session";
}

let _db: Database | undefined;
function db(): Database {
  if (_db) return _db;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const d = new Database(DB_PATH, { create: true });
  d.exec("PRAGMA busy_timeout = 5000;");
  d.exec("PRAGMA journal_mode = WAL;");
  d.exec(`
    CREATE TABLE IF NOT EXISTS tabs(name TEXT PRIMARY KEY, area TEXT, state TEXT, task TEXT, blocked_on TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, to_tab TEXT NOT NULL, from_tab TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT, body TEXT, created_at TEXT NOT NULL, read_at TEXT);
    CREATE INDEX IF NOT EXISTS messages_to ON messages(to_tab, read_at);
    CREATE TABLE IF NOT EXISTS asks(id INTEGER PRIMARY KEY AUTOINCREMENT, from_tab TEXT NOT NULL, question TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', answer TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ref TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory(key TEXT PRIMARY KEY, value TEXT, tab TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS projects(slug TEXT PRIMARY KEY, path TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(name TEXT PRIMARY KEY, pid INTEGER, cwd TEXT, started_at TEXT);
    CREATE TABLE IF NOT EXISTS services(slug TEXT NOT NULL, name TEXT NOT NULL, pid INTEGER, cmd TEXT, log TEXT, started_at TEXT, PRIMARY KEY(slug, name));
  `);
  // Migrations: a global uid on synced rows, asks.updated_at, events.from_tab.
  const cols = (t: string) => (d.query(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
  const add = (t: string, c: string, ty: string) => { if (!cols(t).includes(c)) d.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${ty}`); };
  for (const t of ["messages", "asks", "events"]) {
    add(t, "uid", "TEXT");
    d.exec(`UPDATE ${t} SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ${t}_uid ON ${t}(uid);
      CREATE TRIGGER IF NOT EXISTS ${t}_uid_t AFTER INSERT ON ${t} WHEN NEW.uid IS NULL
        BEGIN UPDATE ${t} SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END;`);
  }
  add("asks", "updated_at", "TEXT");
  add("events", "from_tab", "TEXT");
  add("asks", "answered_by", "TEXT");
  d.exec("CREATE TABLE IF NOT EXISTS hook_seen(session TEXT PRIMARY KEY, last_ask INTEGER NOT NULL)");
  add("hook_seen", "checked_at", "TEXT");
  // Names are per machine: a message can name the machine of the session it is for.
  add("tabs", "machine", "TEXT");
  add("messages", "to_machine", "TEXT");
  add("sessions", "claude_session", "TEXT");
  // Every change to a synced row takes the next number from seq, so peers pull only what changed since last time.
  d.exec(`CREATE TABLE IF NOT EXISTS seq(n INTEGER NOT NULL);
    INSERT INTO seq(n) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM seq);
    CREATE TABLE IF NOT EXISTS peer_cursor(url TEXT PRIMARY KEY, pulled INTEGER NOT NULL DEFAULT -1, pushed INTEGER NOT NULL DEFAULT -1);`);
  for (const t of SYNCED) {
    if (!cols(t).includes("chg")) { d.exec(`ALTER TABLE ${t} ADD COLUMN chg INTEGER`); d.exec(`UPDATE ${t} SET chg = 0`); }
    d.exec(`CREATE TRIGGER IF NOT EXISTS ${t}_chg_i AFTER INSERT ON ${t}
        BEGIN UPDATE seq SET n = n + 1; UPDATE ${t} SET chg = (SELECT n FROM seq) WHERE rowid = NEW.rowid; END;
      CREATE TRIGGER IF NOT EXISTS ${t}_chg_u AFTER UPDATE ON ${t} WHEN NEW.chg IS OLD.chg
        BEGIN UPDATE seq SET n = n + 1; UPDATE ${t} SET chg = (SELECT n FROM seq) WHERE rowid = NEW.rowid; END;`);
  }
  return (_db = d);
}
const SYNCED = ["tabs", "memory", "messages", "asks", "events"];

// This machine's name (machine init sets it), used to address sessions across machines: name@machine.
const myMachine = () => String(machineInfo()?.name || hostname()).toLowerCase();

// Messages for `tab` on this machine: addressed to it here, or to the name on no machine in particular.
const FOR_ME = "to_tab = ?1 AND (to_machine IS NULL OR to_machine = ?2)";

const now = () => new Date().toISOString();
const one = (s: string) => s.replace(/\s+/g, " ").trim();

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined) die(`${name} needs a value`);
  args.splice(i, 2);
  return v;
}

async function stdinText(): Promise<string> {
  if (MCP || process.stdin.isTTY) return "";
  return (await Bun.stdin.text()).trim();
}

// ---------- commands ----------

function cmdState(args: string[]) {
  const sub = args.shift();
  const tab = envTab();
  if (sub === "set") {
    const name = me();
    const blocked = flag(args, "--blocked-on") ?? null;
    const area = flag(args, "--area");
    const task = args.join(" ").trim();
    if (!task) die('usage: ops state set "<task>" [--blocked-on X] [--area A]');
    db().query(
      `INSERT INTO tabs(name, area, state, task, blocked_on, updated_at, machine) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(name) DO UPDATE SET area = COALESCE(?2, area), state = ?3, task = ?4, blocked_on = ?5, updated_at = ?6, machine = ?7`,
    ).run(name, area ?? null, blocked ? "blocked" : "working", task, blocked, now(), myMachine());
    console.log(`state ${name}: ${task}${blocked ? ` (blocked on ${blocked})` : ""}`);
  } else if (sub === "get" || sub === undefined) {
    const target = args[0];
    const rows = target
      ? db().query("SELECT * FROM tabs WHERE name = ?").all(target)
      : args.includes("--all") || !tab
        ? db().query("SELECT * FROM tabs ORDER BY updated_at DESC").all()
        : db().query("SELECT * FROM tabs WHERE name = ?").all(tab);
    if (!rows.length) return console.log(target || tab ? `no state for ${target || tab}` : "no tabs");
    for (const r of rows as any[]) console.log(fmtTab(r));
  } else die("usage: ops state set|get");
}

function fmtTab(r: any) {
  const where = r.machine && r.machine !== myMachine() ? `@${r.machine}` : "";
  return `${r.name}${where}: ${r.task ?? "-"}${r.blocked_on ? ` [blocked on ${r.blocked_on}]` : ""} (${r.updated_at})`;
}

// "name@machine" names one machine's session. A bare name goes to the live session here if there is one,
// else to the machine that last reported a session by that name, else to whichever machine has it.
function resolveTo(to: string): { tab: string; machine: string | null } {
  const at = to.lastIndexOf("@");
  if (at > 0) return { tab: to.slice(0, at), machine: to.slice(at + 1).toLowerCase() };
  if (liveSessions().some((s) => s.name === to)) return { tab: to, machine: myMachine() };
  const t = db().query("SELECT machine FROM tabs WHERE name = ?").get(to) as any;
  return { tab: to, machine: t?.machine ?? null };
}

function cmdSend(args: string[]) {
  const from = me();
  const [toArg, kind, ref, ...rest] = args;
  if (!toArg || !kind) die("usage: ops send <session[@machine]> <kind> <ref> [body]");
  if (!KINDS.includes(kind)) die(`kind must be one of ${KINDS.join(", ")}`);
  const body = rest.join(" ").trim() || null;
  const { tab: to, machine } = resolveTo(toArg);
  const r = db()
    .query("INSERT INTO messages(to_tab, to_machine, from_tab, kind, ref, body, created_at) VALUES(?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .get(to, machine, from, kind, ref && ref !== "-" ? ref : null, body, now()) as { id: number };
  console.log(`sent #${r.id} to ${to}${machine && machine !== myMachine() ? `@${machine}` : ""}`);
}

function fmtMsg(m: any) {
  return `#${m.id} ${m.from_tab} ${m.kind}${m.ref ? ` ${m.ref}` : ""}${m.body ? `: ${one(m.body)}` : ""}`;
}

function cmdInbox(args: string[]) {
  const tab = me();
  const since = flag(args, "--since");
  const peek = args.includes("--peek");
  const rows = (since !== undefined
    ? db().query(`SELECT * FROM messages WHERE ${FOR_ME} AND id > ?3 ORDER BY id`).all(tab, myMachine(), Number(since))
    : db().query(`SELECT * FROM messages WHERE ${FOR_ME} AND read_at IS NULL ORDER BY id`).all(tab, myMachine())) as any[];
  for (const m of rows) console.log(fmtMsg(m));
  if (!rows.length) console.log("inbox empty");
  if (rows.length && !peek) {
    const mark = db().query("UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL");
    const t = now();
    db().transaction(() => rows.forEach((m) => mark.run(t, m.id)))();
  }
}

async function cmdAsk(args: string[]) {
  const from = me();
  const q = args.join(" ").trim() || (await stdinText());
  if (!q) die('usage: ops ask "<question>"');
  const r = db()
    .query("INSERT INTO asks(from_tab, question, created_at) VALUES(?, ?, ?) RETURNING id")
    .get(from, q, now()) as { id: number };
  console.log(`ask #${r.id} open`);
  await askNote({ id: r.id, from_tab: from, question: q });
}

function cmdAsks(args: string[]) {
  const all = args.includes("--all");
  const rows = db()
    .query(`SELECT * FROM asks ${all ? "" : "WHERE status = 'open'"} ORDER BY id`)
    .all() as any[];
  if (!rows.length) return console.log(all ? "no asks" : "no open asks");
  for (const a of rows)
    console.log(`#${a.id} [${a.status}] ${a.from_tab}: ${one(a.question)}${a.answer ? ` => ${one(a.answer)}` : ""}${a.answered_by ? ` (${a.answered_by})` : ""}`);
}

// Tell the user an ask is waiting even when they are not typing in any session: a desktop notification,
// plus a POST to machine.json's notifyUrl if set ({"from","text"}). OPS_NOTIFY=0 or notify: "off" turns it off.
async function notify(title: string, text: string) {
  const m = machineInfo() ?? {};
  if (process.env.OPS_NOTIFY === "0" || m.notify === "off") return;
  try {
    const os = platform();
    let argv: string[] | null = null;
    if (os === "win32") {
      const q = (s: string) => `'${s.replace(/'/g, "''").slice(0, 250)}'`;
      const ps = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; ` +
        `$n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(10000, ${q(title)}, ${q(text)}, 'Info'); Start-Sleep 11; $n.Dispose()`;
      argv = ["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps];
    } else if (os === "darwin") {
      const q = (s: string) => JSON.stringify(s.slice(0, 250));
      argv = ["osascript", "-e", `display notification ${q(text)} with title ${q(title)}`];
    } else if (which("notify-send")) argv = ["notify-send", title, text.slice(0, 250)];
    if (argv) spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {}
  if (m.notifyUrl) {
    try {
      await fetch(m.notifyUrl, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "ops", text: `${title}: ${text}` }), signal: AbortSignal.timeout(2000) });
    } catch {}
  }
}

const askNote = (a: any) => notify(`ops: ask #${a.id} from ${a.from_tab}`, `${one(a.question)} (answer in any Claude Code session)`);

// Which ops session a hook runs for: the MCP server records Claude Code's session id; else the one live session in that folder.
function sessionFor(input: any): string | undefined {
  const live = liveSessions();
  const byId = input.session_id && live.find((s) => s.claude_session === input.session_id);
  if (byId) return byId.name;
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").toLowerCase();
  const here = input.cwd ? live.filter((s) => s.cwd && norm(s.cwd) === norm(input.cwd)) : [];
  if (here.length !== 1) return undefined;
  if (input.session_id) db().query("UPDATE sessions SET claude_session = ? WHERE name = ?").run(input.session_id, here[0].name);
  return here[0].name;
}

// What arrived for an ops session since its hook last looked: unread messages (now read) and answers to its asks.
function arrivals(tab: string, hookKey: string): string[] {
  const d = db();
  const out: string[] = [];
  const msgs = d.query(`SELECT * FROM messages WHERE ${FOR_ME} AND read_at IS NULL ORDER BY id`).all(tab, myMachine()) as any[];
  if (msgs.length) d.query(`UPDATE messages SET read_at = ? WHERE id IN (${msgs.map(() => "?").join(",")})`).run(now(), ...msgs.map((m) => m.id));
  msgs.forEach((m) => out.push(`message ${fmtMsg(m)}`));
  const seen = (d.query("SELECT checked_at FROM hook_seen WHERE session = ?").get(hookKey) as any)?.checked_at;
  const t = now();
  if (seen) for (const a of d.query("SELECT * FROM asks WHERE from_tab = ? AND status = 'closed' AND updated_at > ? ORDER BY id").all(tab, seen) as any[])
    out.push(`answer #${a.id} ${one(a.question)} => ${one(a.answer ?? "")}`);
  d.query("INSERT INTO hook_seen(session, last_ask, checked_at) VALUES(?, 0, ?) ON CONFLICT(session) DO UPDATE SET checked_at = excluded.checked_at").run(hookKey, t);
  return out;
}

// Claude Code hooks, installed by ops mcp install:
// prompt (UserPromptSubmit): when the user types in any session, asks opened since that session last saw them,
//   and whatever arrived for this session, join its context, so the user can answer right there.
// stop (Stop): when a session ends its turn with messages or answers waiting, it keeps going instead of idling.
async function cmdHook(args: string[]) {
  const kind = args[0];
  if (kind !== "prompt" && kind !== "stop") die("usage: ops hook prompt|stop");
  let input: any = {};
  try { input = JSON.parse(await stdinText()) ?? {}; } catch {}
  const session = String(input.session_id ?? "");
  const tab = sessionFor(input);
  const got = tab ? arrivals(tab, `${session || tab}#${tab}`) : [];
  if (kind === "stop") {
    if (got.length) console.log(JSON.stringify({ decision: "block", reason: `ops: new for ${tab} while you worked:\n${got.join("\n")}` }));
    return;
  }
  if (got.length) { console.log(`ops: new for this session (${tab}):`); got.forEach((l) => console.log(l)); }
  const d = db();
  const open = d.query("SELECT id, from_tab, question FROM asks WHERE status = 'open' ORDER BY id").all() as any[];
  if (!open.length) return;
  const last = session ? ((d.query("SELECT last_ask FROM hook_seen WHERE session = ?").get(session) as any)?.last_ask ?? 0) : 0;
  const fresh = open.filter((a) => a.id > last);
  if (session) d.query("INSERT INTO hook_seen(session, last_ask) VALUES(?1, ?2) ON CONFLICT(session) DO UPDATE SET last_ask = ?2").run(session, Math.max(last, ...open.map((a) => a.id)));
  if (!fresh.length) return;
  const older = open.length - fresh.length;
  console.log(`ops: open asks for the user. Tell them about these. If the user answers one, call the ops answer tool with their words.`);
  for (const a of fresh) console.log(`#${a.id} from ${a.from_tab}: ${one(a.question)}`);
  if (older) console.log(`(${older} earlier ask${older > 1 ? "s" : ""} still open: asks tool)`);
}

function cmdAnswer(args: string[]) {
  // Asks are closed by the user: from a plain terminal, or by telling any Claude Code session, which relays
  // their words through the MCP answer tool (Claude Code shows that call, so the user can gate it).
  // From a shell inside Claude Code only the producer may close one.
  const tab = envTab() || (process.env.CLAUDECODE ? me() : "");
  if (tab && tab !== "producer" && !MCP) die("only the user or the producer answers asks");
  const by = MCP && tab !== "producer" ? `user via ${tab}` : tab || "user";
  const [id, ...rest] = args;
  const answer = rest.join(" ").trim();
  if (!id || !answer) die('usage: ops answer <id> "<answer>"');
  const r = db().query("UPDATE asks SET status = 'closed', answer = ?, answered_by = ?, updated_at = ? WHERE id = ? AND status = 'open'").run(answer, by, now(), Number(id));
  if (!r.changes) die(`no open ask #${id}`);
  console.log(`ask #${id} closed`);
}

async function cmdMem(args: string[]) {
  const sub = args.shift();
  if (sub === "get") {
    const key = args[0];
    if (!key) {
      const rows = db().query("SELECT key, value FROM memory ORDER BY key").all() as any[];
      for (const r of rows) console.log(`${r.key} = ${one(r.value ?? "")}`);
      if (!rows.length) console.log("memory empty");
      return;
    }
    const r = db().query("SELECT value FROM memory WHERE key = ?").get(key) as any;
    if (!r) die(`no memory for ${key}`);
    console.log(r.value);
  } else if (sub === "set") {
    const key = args.shift();
    const value = args.join(" ").trim() || (await stdinText());
    if (!key || !value) die("usage: ops mem set <key> <value>  (or value on stdin)");
    db().query(
      `INSERT INTO memory(key, value, tab, updated_at) VALUES(?1, ?2, ?3, ?4)
       ON CONFLICT(key) DO UPDATE SET value = ?2, tab = ?3, updated_at = ?4`,
    ).run(key, value, envTab() || (process.env.CLAUDECODE ? me() : "user"), now());
    console.log(`mem ${key} set`);
  } else die("usage: ops mem get|set <key> [value]");
}

function cmdContext() {
  const tab = me();
  const MAX = 150;
  const out: string[] = [`# ops context: ${tab}`];
  for (const f of ["PRODUCER_HANDOFF.md", "HANDOFF.md"])
    if (existsSync(f)) { out.push(`handoff: ${resolve(f)} (read it first)`); break; }
  const st = db().query("SELECT * FROM tabs WHERE name = ?").get(tab) as any;
  out.push(st ? `state: ${fmtTab(st)}` : "state: none (set it: ops state set \"<task>\")");
  const msgs = db().query(`SELECT * FROM messages WHERE ${FOR_ME} AND read_at IS NULL ORDER BY id`).all(tab, myMachine()) as any[];
  out.push(`## inbox (${msgs.length} unread; ops inbox marks them read)`);
  msgs.slice(0, 60).forEach((m) => out.push(fmtMsg(m)));
  if (msgs.length > 60) out.push(`... ${msgs.length - 60} more`);
  const asks = db()
    .query("SELECT * FROM asks WHERE from_tab = ? AND (status = 'open' OR id IN (SELECT id FROM asks WHERE from_tab = ? AND status = 'closed' ORDER BY id DESC LIMIT 10)) ORDER BY id")
    .all(tab, tab) as any[];
  out.push(`## my asks (${asks.filter((a) => a.status === "open").length} open)`);
  asks.forEach((a) => out.push(`#${a.id} [${a.status}] ${one(a.question)}${a.answer ? ` => ${one(a.answer)}` : ""}`));
  const others = db().query("SELECT * FROM tabs WHERE name != ? ORDER BY updated_at DESC LIMIT 20").all(tab) as any[];
  if (others.length) { out.push("## other tabs"); others.forEach((r) => out.push(fmtTab(r))); }
  const lines = out.flatMap((l) => l.split("\n")).map((l) => (l.length > 300 ? l.slice(0, 297) + "..." : l));
  console.log(lines.slice(0, MAX).join("\n"));
}

function writeIfAbsent(path: string, content: string, label: string) {
  if (existsSync(path)) return console.log(`${label}: exists, kept`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  console.log(`${label}: created ${path}`);
}

function cmdInit(args: string[]) {
  const slug = args[0];
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) die("usage: ops init <slug>  (lowercase, digits, dashes)");
  const repo = join(ROOT, slug);
  db();
  console.log(`store: ${DB_PATH}`);
  if (!existsSync(repo)) { mkdirSync(repo, { recursive: true }); console.log(`repo dir: created ${repo}`); }
  else console.log(`repo dir: exists ${repo}`);
  if (!existsSync(join(repo, ".git"))) {
    const r = Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
    console.log(r.exitCode === 0 ? "git: initialized (main)" : "git: init failed");
  } else console.log("git: exists, kept");
  writeIfAbsent(join(repo, ".gitignore"), "node_modules/\n.env\n*.db\n*.db-wal\n*.db-shm\n", ".gitignore");
  const cfg = {
    slug,
    repo,
    worktrees: join(ROOT, `${slug}-wt`),
    remote: { name: "cf", namespace: "vlerp", repo: slug },
    game: { worker: `${slug}-game`, host: `${slug}.vlerp.dev` },
    devlog: { worker: `${slug}-devlog`, url: `devlog.vlerp.dev/${slug}`, posts: `devlog/public/${slug}/`, gallery: `devlog.vlerp.dev/${slug}/gallery/` },
    status: { public: false, url: `status.vlerp.dev/${slug}/` },
    localOrigin: null,
    export: "ops-export",
  };
  writeIfAbsent(join(repo, "ops.json"), JSON.stringify(cfg, null, 2) + "\n", "ops.json");
  writeIfAbsent(
    join(repo, "CLAUDE.md"),
    `# ${slug}\n\nYou share this machine with other Claude Code sessions. Coordinate through the \`ops\` CLI; run these yourself, the user does not.\nYour session name is OPS_TAB, or the folder name if unset. \`ops context\` (run by the SessionStart hook) shows your state, inbox and asks.\n- When you start or switch work: \`ops state set "<task>"\` (add \`--blocked-on X\` when waiting).\n- To hand work to another session: \`ops send <session> <handoff|request|verdict|note> <file-or-ref> "<one line>"\`. Pointers, not logs.\n- To wait for a reply instead of polling: \`ops watch --timeout 600\`.\n- Questions or approvals for the user: \`ops ask "<question>"\`, never a message to another session.\n- Shared facts: \`ops mem get|set <key>\`. Landings and gate results: \`ops event <kind> <ref>\`.\nProject defaults and services live in ops.json.\n`,
    "CLAUDE.md",
  );
  const hookCmd = FROM_SOURCE ? `bun "${join(OPS_DIR, "src", "ops.ts").replace(/\\/g, "/")}" context` : "ops context";
  writeIfAbsent(
    join(repo, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: hookCmd }] }] } }, null, 2) + "\n",
    "hook",
  );
  const exp = join(repo, "ops-export");
  if (!existsSync(exp)) { mkdirSync(exp); writeFileSync(join(exp, ".gitkeep"), ""); console.log(`export: created ${exp}`); }
  else console.log("export: exists, kept");
  const ins = db().query("INSERT OR IGNORE INTO projects(slug, path, created_at) VALUES(?, ?, ?)").run(slug, repo, now());
  console.log(`project: ${ins.changes ? "registered" : "already registered"} ${slug}`);
  console.log("cloudflare/remote/devlog: not in milestone 1, skipped");
}

function cmdStart(args: string[]) {
  const slug = args[0];
  if (!slug) die("usage: ops start <slug>");
  const repo = join(ROOT, slug);
  if (!existsSync(join(repo, "ops.json"))) {
    console.log(`start: no ops.json for ${slug}, running init with defaults`);
    cmdInit([slug]);
  }
  for (const f of ["PRODUCER_HANDOFF.md", "HANDOFF.md"])
    if (existsSync(join(repo, f))) { console.log(`handoff: ${join(repo, f)} (read it first)`); break; }
  const open = db().query("SELECT COUNT(*) AS n FROM asks WHERE status = 'open'").get() as any;
  console.log(`asks: ${open.n} open (ops asks)`);
  const tab = envTab();
  const st = tab ? (db().query("SELECT * FROM tabs WHERE name = ?").get(tab) as any) : null;
  console.log(st ? `task: ${st.task}` : `task: none set; cd ${repo} and run ops state set "<task>"`);
}

function cmdMachine(args: string[]) {
  if (args.shift() !== "init") die("usage: ops machine init [--name N] [--role pc|mac|laptop]");
  const path = MACHINE_FILE;
  const nameF = flag(args, "--name");
  const roleF = flag(args, "--role");
  if (roleF && !["pc", "mac", "laptop"].includes(roleF)) die("role must be pc, mac or laptop");
  if (existsSync(path)) {
    const m = JSON.parse(readFileSync(path, "utf8"));
    return console.log(`machine: exists ${m.name} (${m.os}, ${m.role}), kept`);
  }
  const os = platform() === "win32" ? "windows" : platform() === "darwin" ? "mac" : platform();
  const m = {
    name: nameF || hostname().toLowerCase(),
    os,
    role: roleF || (os === "mac" ? "mac" : "pc"),
    fleetId: randomUUID(),
    root: ROOT,
    createdAt: now(),
  };
  saveMachine(m);
  console.log(`machine: created ${m.name} (${m.os}, ${m.role}) at ${path}`);
}


// ---------- events ----------

function cmdEvent(args: string[]) {
  const [kind, ref, ...rest] = args;
  if (!kind) die("usage: ops event <kind> <ref> [note]");
  const r = db().query("INSERT INTO events(kind, ref, at, from_tab) VALUES(?, ?, ?, ?) RETURNING id")
    .get(kind, [ref, ...rest].filter(Boolean).join(" ") || null, now(), me()) as { id: number };
  console.log(`event #${r.id} ${kind}`);
}

function fmtEvent(e: any) {
  return `#${e.id} ${e.at.slice(0, 16).replace("T", " ")} ${e.kind}${e.ref ? ` ${e.ref}` : ""}${e.from_tab ? ` (${e.from_tab})` : ""}`;
}

function cmdEvents(args: string[]) {
  const since = Number(flag(args, "--since") ?? 0);
  const limit = Number(flag(args, "--limit") ?? 50);
  const rows = db().query("SELECT * FROM (SELECT * FROM events WHERE id > ? ORDER BY id DESC LIMIT ?) ORDER BY id").all(since, limit) as any[];
  rows.forEach((e) => console.log(fmtEvent(e)));
  if (!rows.length) console.log("no events");
}

// ---------- watch: block until something new for me ----------

// Waits until something new arrives for `tab`: a message, an answer to one of its asks, or (optionally) an event.
// Unread messages already waiting count, so it returns at once if the inbox is not empty; it marks what it returns read. Null on timeout.
async function watchLines(tab: string, timeoutS: number, withEvents: boolean): Promise<string[] | null> {
  const d = db();
  const maxEv = (d.query("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as any).m;
  const closed = new Set((d.query("SELECT id FROM asks WHERE from_tab = ? AND status = 'closed'").all(tab) as any[]).map((a) => a.id));
  const deadline = timeoutS ? Date.now() + timeoutS * 1000 : Infinity;
  let ver = -1;
  while (Date.now() < deadline) {
    const v = (d.query("PRAGMA data_version").get() as any).data_version;
    if (v !== ver) {
      ver = v;
      const out: string[] = [];
      const msgs = d.query(`SELECT * FROM messages WHERE ${FOR_ME} AND read_at IS NULL ORDER BY id`).all(tab, myMachine()) as any[];
      for (const m of msgs) out.push(`message ${fmtMsg(m)}`);
      // Delivered is read, as with inbox.
      if (msgs.length) d.query(`UPDATE messages SET read_at = ? WHERE id IN (${msgs.map(() => "?").join(",")})`).run(now(), ...msgs.map((m) => m.id));
      for (const a of d.query("SELECT * FROM asks WHERE from_tab = ? AND status = 'closed' ORDER BY id").all(tab) as any[])
        if (!closed.has(a.id)) out.push(`answer #${a.id} ${one(a.question)} => ${one(a.answer ?? "")}`);
      if (withEvents) for (const e of d.query("SELECT * FROM events WHERE id > ? ORDER BY id").all(maxEv) as any[]) out.push(`event ${fmtEvent(e)}`);
      if (out.length) return out;
    }
    await Bun.sleep(400);
  }
  return null;
}

async function cmdWatch(args: string[]) {
  const timeout = Number(flag(args, "--timeout") ?? 0);
  const lines = await watchLines(me(), timeout, args.includes("--events"));
  if (lines) return lines.forEach((l) => console.log(l));
  console.log("watch: timed out, nothing new");
  process.exit(2);
}

// ---------- projects and services ----------

function projectOf(slugArg?: string): { slug: string; dir: string; cfg: any } {
  let dir: string;
  if (slugArg) {
    const r = db().query("SELECT path FROM projects WHERE slug = ?").get(slugArg) as any;
    dir = r?.path ?? join(ROOT, slugArg);
  } else {
    dir = process.cwd();
    while (!existsSync(join(dir, "ops.json")) && dirname(dir) !== dir) dir = dirname(dir);
  }
  const f = join(dir, "ops.json");
  if (!existsSync(f)) die(slugArg ? `no ops.json for ${slugArg} (run ops init ${slugArg})` : "no ops.json here or above; pass a slug");
  const cfg = JSON.parse(readFileSync(f, "utf8"));
  return { slug: cfg.slug ?? basename(dir), dir, cfg };
}

function alive(pid?: number | null): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = connect({ host: "127.0.0.1", port }, () => { s.destroy(); res(true); });
    s.on("error", () => res(false));
    s.setTimeout(500, () => { s.destroy(); res(false); });
  });
}

async function serviceStatus(slug: string, sv: any) {
  const row = db().query("SELECT * FROM services WHERE slug = ? AND name = ?").get(slug, sv.name) as any;
  const running = alive(row?.pid);
  const listening = sv.port ? await portOpen(sv.port) : undefined;
  return { row, running, listening, up: running || listening === true };
}

async function cmdUp(args: string[]) {
  const only = flag(args, "--only");
  const { slug, dir, cfg } = projectOf(args[0]);
  const services: any[] = (cfg.services ?? []).filter((s: any) => !only || s.name === only);
  if (!services.length) return console.log(`up: ${slug} has no services in ops.json ("services": [{"name","cmd","cwd","port"}])`);
  const logs = join(HOME_OPS, "logs");
  mkdirSync(logs, { recursive: true });
  for (const sv of services) {
    const st = await serviceStatus(slug, sv);
    if (st.up) { console.log(`${sv.name}: already up${sv.port ? ` on :${sv.port}` : ""}`); continue; }
    const log = join(logs, `${slug}-${sv.name}.log`);
    appendFileSync(log, `\n--- ${now()} ops up: ${sv.cmd}\n`);
    const fd = openSync(log, "a");
    const child = spawn(sv.cmd, { cwd: resolve(dir, sv.cwd ?? "."), shell: true, detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env: { ...process.env, ...(sv.env ?? {}) } });
    child.unref();
    db().query(`INSERT INTO services(slug, name, pid, cmd, log, started_at) VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug, name) DO UPDATE SET pid = excluded.pid, cmd = excluded.cmd, log = excluded.log, started_at = excluded.started_at`)
      .run(slug, sv.name, child.pid ?? null, sv.cmd, log, now());
    console.log(`${sv.name}: started (pid ${child.pid}), log ${log}`);
  }
}

async function cmdPs(args: string[]) {
  const { slug, cfg } = projectOf(args[0]);
  const services: any[] = cfg.services ?? [];
  if (!services.length) return console.log(`${slug}: no services`);
  for (const sv of services) {
    const st = await serviceStatus(slug, sv);
    console.log(`${sv.name}: ${st.up ? "up" : "down"}${st.row?.pid && st.running ? ` pid ${st.row.pid}` : ""}${sv.port ? ` :${sv.port}${st.listening ? "" : " (not listening)"}` : ""}`);
  }
}

function killTree(pid: number) {
  if (platform() === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} } }
}

function cmdDown(args: string[]) {
  const only = flag(args, "--only");
  const { slug } = projectOf(args[0]);
  const rows = db().query("SELECT * FROM services WHERE slug = ?").all(slug) as any[];
  let n = 0;
  for (const r of rows) {
    if (only && r.name !== only) continue;
    if (alive(r.pid)) { killTree(r.pid); n++; console.log(`${r.name}: stopped (pid ${r.pid})`); }
    db().query("UPDATE services SET pid = NULL WHERE slug = ? AND name = ?").run(slug, r.name);
  }
  if (!n) console.log("down: nothing ops started is running");
}

// ---------- model: run a local model, print the output path ----------

async function cmdModel(args: string[]) {
  const [name, promptFile] = args;
  if (!name || !promptFile) die("usage: ops model <name> <prompt-file>");
  if (!existsSync(promptFile)) die(`no file ${promptFile}`);
  const memUrl = (db().query("SELECT value FROM memory WHERE key = 'model.url'").get() as any)?.value;
  const base = (process.env.OPS_MODEL_URL || memUrl || "http://127.0.0.1:11434/v1").replace(/\/$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: name, messages: [{ role: "user", content: readFileSync(promptFile, "utf8") }], stream: false }),
    });
  } catch {
    die(`no model server at ${base} (set OPS_MODEL_URL or ops mem set model.url <url>; any OpenAI-compatible /v1 endpoint)`);
  }
  if (!res.ok) die(`model server ${res.status}: ${one((await res.text()).slice(0, 200))}`);
  const j: any = await res.json();
  const text = j.choices?.[0]?.message?.content ?? "";
  const out = join(HOME_OPS, "out");
  mkdirSync(out, { recursive: true });
  const file = join(out, `${now().replace(/[:.]/g, "-")}-${name.replace(/[^\w.-]+/g, "_")}.md`);
  writeFileSync(file, text);
  console.log(file);
}

// ---------- open: start a new Claude Code session in a new terminal ----------

function which(cmd: string): boolean {
  const r = spawnSync(platform() === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
  return r.status === 0;
}

// Terminals where opening an OS window or tab is the right move; any other TERM_PROGRAM is treated as a host app.
const PLAIN_TERMINALS = new Set(["apple_terminal", "iterm.app", "wezterm", "vscode", "hyper", "ghostty", "alacritty", "kitty", "tmux", "warpterminal", "rio", "tabby"]);

function cmdOpen(args: string[]) {
  const dry = args.includes("--dry-run");
  if (dry) args.splice(args.indexOf("--dry-run"), 1);
  const ownWindow = args.includes("--window");
  if (ownWindow) args.splice(args.indexOf("--window"), 1);
  const lineOnly = args.includes("--print");
  if (lineOnly) args.splice(args.indexOf("--print"), 1);
  const project = flag(args, "--project");
  const inDir = flag(args, "--in");
  const run = flag(args, "--cmd") ?? "claude";
  const name = args.shift();
  const prompt = args.join(" ").trim();
  if (!name || !/^[\w.-]+$/.test(name)) die('usage: ops open <name> [--project slug | --in dir] ["first prompt"]');
  const dir = resolve(inDir ?? (project ? projectOf(project).dir : process.cwd()));
  const launch = join(HOME_OPS, "launch");
  mkdirSync(launch, { recursive: true });
  const promptFile = join(launch, `${name}.prompt.txt`);
  writeFileSync(promptFile, prompt);
  let script: string, argv: string[], how: string, run1: string;
  if (platform() === "win32") {
    script = join(launch, `${name}.ps1`);
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    writeFileSync(script, `$env:OPS_TAB = ${q(name)}\r\n$host.UI.RawUI.WindowTitle = ${q(name)}\r\nSet-Location -LiteralPath ${q(dir)}\r\n` +
      (prompt ? `${run} (Get-Content -Raw -LiteralPath ${q(promptFile)})\r\n` : `${run}\r\n`));
    const ps = ["powershell", "-NoExit", "-ExecutionPolicy", "Bypass", "-File", script];
    if (which("wt")) { argv = ["wt", "-w", "0", "new-tab", "--title", name, ...ps]; how = "Windows Terminal tab"; }
    else { argv = ["cmd", "/c", "start", name, ...ps]; how = "new console window"; }
    run1 = `powershell -NoExit -ExecutionPolicy Bypass -File '${script}'`;
  } else {
    script = join(launch, `${name}.sh`);
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    writeFileSync(script, `#!/bin/sh\nexport OPS_TAB=${q(name)}\nprintf '\\033]0;%s\\007' ${q(name)}\ncd ${q(dir)} || exit 1\n` +
      (prompt ? `exec ${run} "$(cat ${q(promptFile)})"\n` : `exec ${run}\n`), { mode: 0o755 });
    run1 = `sh ${q(script)}`;
    if (process.env.TMUX) { argv = ["tmux", "new-window", "-n", name, script]; how = "tmux window"; }
    else if (platform() === "darwin") {
      const term = existsSync("/Applications/iTerm.app") ? "iTerm" : "Terminal";
      argv = ["open", "-a", term, script]; how = `${term} window`;
    } else if (which("x-terminal-emulator")) { argv = ["x-terminal-emulator", "-e", script]; how = "terminal window"; }
    else if (which("gnome-terminal")) { argv = ["gnome-terminal", "--title", name, "--", script]; how = "terminal window"; }
    else { console.log(`open: no terminal found; run this in a new terminal: ${script}`); return; }
  }
  // Inside an app we don't drive (a terminal manager or agent app announces itself in TERM_PROGRAM),
  // a tab in that app beats a stray OS window. The app may give Claude its own tool for opening tabs.
  const hostApp = !process.env.TMUX && process.env.TERM_PROGRAM && !PLAIN_TERMINALS.has(process.env.TERM_PROGRAM.toLowerCase()) ? process.env.TERM_PROGRAM : "";
  if (lineOnly || (hostApp && !ownWindow)) {
    if (!lineOnly) console.log(`open: this session runs inside ${hostApp}. If you have a tool from it that opens a terminal tab, open one titled "${name}" in ${dir} and run this line in it; otherwise call open again with window: true.`);
    console.log(run1);
    return;
  }
  if (dry) { console.log(`open: would run ${argv.join(" ")}`); console.log(`script ${script}:\n${readFileSync(script, "utf8").trim()}`); return; }
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
  child.unref();
  console.log(`open: ${name} in a ${how} at ${dir}`);
}

// ---------- sync between machines: rows as JSON lines, in a shared folder or over HTTP ----------

// Rows changed after `since` (every synced row carries the seq number of its last change); -1 is everything.
function exportRows(since = -1): string {
  const d = db();
  const lines: string[] = [];
  const q = (sql: string) => d.query(`${sql} WHERE chg > ?`).all(since) as any[];
  for (const r of q("SELECT name, area, state, task, blocked_on, updated_at, machine FROM tabs")) lines.push(JSON.stringify({ t: "tabs", ...r }));
  for (const r of q("SELECT key, value, tab, updated_at FROM memory")) lines.push(JSON.stringify({ t: "memory", ...r }));
  for (const r of q("SELECT uid, to_tab, to_machine, from_tab, kind, ref, body, created_at, read_at FROM messages")) lines.push(JSON.stringify({ t: "messages", ...r }));
  for (const r of q("SELECT uid, from_tab, question, status, answer, answered_by, created_at, updated_at FROM asks")) lines.push(JSON.stringify({ t: "asks", ...r }));
  for (const r of q("SELECT uid, kind, ref, at, from_tab FROM events")) lines.push(JSON.stringify({ t: "events", ...r }));
  return lines.length ? lines.join("\n") + "\n" : "";
}

const seqNow = () => (db().query("SELECT n FROM seq").get() as any).n as number;

// Applies rows from another machine. A row that changes nothing is not written, so rows echoed back stop there.
// Returns how many rows changed and the asks that arrived open, so the user can be told.
function importRows(text: string): { n: number; asks: any[] } {
  const d = db();
  let n = 0;
  const asks: any[] = [];
  const newer = (a?: string | null, b?: string | null) => (a ?? "") > (b ?? "");
  d.transaction(() => {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if (r.t === "tabs") {
        const cur = d.query("SELECT updated_at FROM tabs WHERE name = ?").get(r.name) as any;
        if (!cur || newer(r.updated_at, cur.updated_at)) {
          d.query(`INSERT INTO tabs(name, area, state, task, blocked_on, updated_at, machine) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(name) DO UPDATE SET area = ?2, state = ?3, task = ?4, blocked_on = ?5, updated_at = ?6, machine = ?7`)
            .run(r.name, r.area, r.state, r.task, r.blocked_on, r.updated_at, r.machine ?? null); n++;
        }
      } else if (r.t === "memory") {
        const cur = d.query("SELECT updated_at FROM memory WHERE key = ?").get(r.key) as any;
        if (!cur || newer(r.updated_at, cur.updated_at)) {
          d.query(`INSERT INTO memory(key, value, tab, updated_at) VALUES(?1, ?2, ?3, ?4)
            ON CONFLICT(key) DO UPDATE SET value = ?2, tab = ?3, updated_at = ?4`).run(r.key, r.value, r.tab, r.updated_at); n++;
        }
      } else if (r.t === "messages") {
        const c = d.query("INSERT OR IGNORE INTO messages(uid, to_tab, to_machine, from_tab, kind, ref, body, created_at, read_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(r.uid, r.to_tab, r.to_machine ?? null, r.from_tab, r.kind, r.ref, r.body, r.created_at, r.read_at ?? null).changes;
        n += c;
        // Read on the machine that delivered it is read everywhere.
        if (!c && r.read_at) n += d.query("UPDATE messages SET read_at = ? WHERE uid = ? AND read_at IS NULL").run(r.read_at, r.uid).changes;
      } else if (r.t === "asks") {
        const cur = d.query("SELECT updated_at, status FROM asks WHERE uid = ?").get(r.uid) as any;
        if (!cur) {
          const a = d.query("INSERT INTO asks(uid, from_tab, question, status, answer, answered_by, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?) RETURNING id")
            .get(r.uid, r.from_tab, r.question, r.status, r.answer, r.answered_by ?? null, r.created_at, r.updated_at) as any;
          n++;
          if (r.status === "open") asks.push({ id: a.id, from_tab: r.from_tab, question: r.question });
        } else if (r.status === "closed" && cur.status === "open") n += d.query("UPDATE asks SET status = 'closed', answer = ?, answered_by = ?, updated_at = ? WHERE uid = ?").run(r.answer, r.answered_by ?? null, r.updated_at, r.uid).changes;
      } else if (r.t === "events") {
        n += d.query("INSERT OR IGNORE INTO events(uid, kind, ref, at, from_tab) VALUES(?, ?, ?, ?, ?)").run(r.uid, r.kind, r.ref, r.at, r.from_tab).changes;
      }
    }
  })();
  return { n, asks };
}

async function takeRows(text: string): Promise<number> {
  const { n, asks } = importRows(text);
  for (const a of asks) await askNote(a);
  return n;
}

function cmdJoin(args: string[]) {
  const dir = args[0];
  if (!dir) die("usage: ops join <shared-folder>   (a folder every machine can read and write: a synced drive or a git checkout)");
  const m = machineInfo() ?? die("run ops machine init first");
  m.fleetDir = resolve(dir);
  saveMachine(m);
  console.log(`join: ${m.name} uses ${m.fleetDir}`);
  return cmdSync([]);
}

// ---------- peers: machines talk to each other over HTTP ----------
// Every request carries x-ops-auth: "<unix seconds>.<hmac(secret, seconds + method + path)>", accepted within
// five minutes, so the fleet secret never crosses the wire. Bodies are AES-256-GCM sealed with a key derived from it.

const PEER_PORT = 5299;

function fleetSecret(m: any): string {
  if (!m.fleetSecret) { m.fleetSecret = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""); saveMachine(m); }
  return m.fleetSecret;
}

function peerUrl(u: string): string {
  if (!/^https?:\/\//.test(u)) u = `http://${u}`;
  const url = new URL(u);
  if (!url.port && url.protocol === "http:") url.port = String(PEER_PORT);
  return url.origin;
}

const authSig = (secret: string, ts: string, method: string, path: string) => createHmac("sha256", secret).update(`${ts}\n${method}\n${path}`).digest("hex");
const authHeader = (secret: string, method: string, path: string) => { const ts = String(Math.floor(Date.now() / 1000)); return `${ts}.${authSig(secret, ts, method, path)}`; };
function authOk(secret: string, header: string | null, method: string, path: string): boolean {
  const [ts, sig] = (header ?? "").split(".");
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const want = authSig(secret, ts, method, path);
  return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
const boxKey = (secret: string) => createHash("sha256").update(`ops-fleet-box\n${secret}`).digest();
function seal(secret: string, text: string): Uint8Array {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", boxKey(secret), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
function unseal(secret: string, buf: Uint8Array): string {
  const b = Buffer.from(buf);
  const dc = createDecipheriv("aes-256-gcm", boxKey(secret), b.subarray(0, 12));
  dc.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([dc.update(b.subarray(28)), dc.final()]).toString("utf8");
}

// Pull what changed there since last time, push what changed here since last time.
async function syncPeer(m: any, url: string, full = false): Promise<string> {
  const secret = fleetSecret(m);
  const d = db();
  d.query("INSERT OR IGNORE INTO peer_cursor(url) VALUES(?)").run(url);
  const cur = full ? { pulled: -1, pushed: -1 } : d.query("SELECT pulled, pushed FROM peer_cursor WHERE url = ?").get(url) as any;
  const call = (method: string, path: string, body?: Uint8Array) => fetch(`${url}${path}`, {
    method, body, signal: AbortSignal.timeout(8000),
    headers: { "x-ops-auth": authHeader(secret, method, path), "x-ops-machine": m.name },
  });
  try {
    let path = `/ops/v2/rows?since=${cur.pulled}`;
    let got = await call("GET", path);
    if (got.status === 404) return `${url}: that machine runs an older ops (ops update there)`;
    if (got.status === 401) return `${url}: refused (fleet secret differs; run ops peer secret <value> with the other machine's secret)`;
    if (!got.ok) return `${url}: ${got.status}`;
    let theirSeq = Number(got.headers.get("x-ops-seq") ?? -1);
    // Their store started over: take everything again.
    if (theirSeq < cur.pulled) { path = "/ops/v2/rows?since=-1"; got = await call("GET", path); theirSeq = Number(got.headers.get("x-ops-seq") ?? -1); }
    const peerName = got.headers.get("x-ops-machine") ?? url;
    const n = await takeRows(unseal(secret, new Uint8Array(await got.arrayBuffer())));
    d.query("UPDATE peer_cursor SET pulled = ? WHERE url = ?").run(theirSeq, url);
    const mine = seqNow();
    const out = exportRows(cur.pushed);
    let pushed = "0 rows taken";
    if (out) {
      const put = await call("POST", "/ops/v2/rows", seal(secret, out));
      if (!put.ok) return `${peerName}: ${n} rows in, push failed ${put.status}`;
      pushed = unseal(secret, new Uint8Array(await put.arrayBuffer())).trim();
    }
    d.query("UPDATE peer_cursor SET pushed = ? WHERE url = ?").run(mine, url);
    return `${peerName}: ${n} rows in, ${pushed}`;
  } catch (e: any) {
    return `${url}: unreachable (${e.name === "TimeoutError" ? "timeout" : e.code ?? e.message})`;
  }
}

async function cmdSync(args: string[]) {
  const full = args.includes("--full");
  if (full) args.splice(args.indexOf("--full"), 1);
  const m = machineInfo() ?? die("run ops machine init first");
  const dir = args[0] ? resolve(args[0]) : m.fleetDir;
  const peers: string[] = m.peers ?? [];
  if (!dir && !peers.length) die("nothing to sync with: ops peer add <host[:port]> or ops join <shared-folder>");
  if (dir) {
    mkdirSync(dir, { recursive: true });
    let imported = 0, files = 0;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== `${m.name}.jsonl`)) {
      imported += await takeRows(readFileSync(join(dir, f), "utf8")); files++;
    }
    writeFileSync(join(dir, `${m.name}.jsonl`), exportRows());
    console.log(`sync: ${imported} rows in from ${files} machine(s) in ${dir}, wrote ${m.name}.jsonl`);
  }
  for (const p of peers) console.log(`sync: ${await syncPeer(m, p, full)}`);
}

async function cmdPeer(args: string[]) {
  const sub = args.shift();
  const m = machineInfo() ?? die("run ops machine init first");
  m.peers ??= [];
  if (sub === "add") {
    if (!args[0]) die("usage: ops peer add <host[:port] | http://host:port>");
    const u = peerUrl(args[0]);
    if (!m.peers.includes(u)) m.peers.push(u);
    saveMachine(m);
    console.log(`peer: added ${u}; that machine needs the same fleet secret (ops peer secret)`);
    const started = await ensureServe();
    if (started) console.log(`peer: ${started}`);
  } else if (sub === "rm") {
    const u = peerUrl(args[0] ?? die("usage: ops peer rm <url>"));
    m.peers = m.peers.filter((p: string) => p !== u);
    saveMachine(m);
    db().query("DELETE FROM peer_cursor WHERE url = ?").run(u);
    console.log(`peer: removed ${u}`);
  } else if (sub === "secret") {
    if (args[0]) { m.fleetSecret = args[0]; saveMachine(m); db().exec("DELETE FROM peer_cursor"); console.log("peer: fleet secret set"); }
    else console.log(fleetSecret(m));
  } else if (sub === "list" || !sub) {
    if (!m.peers.length) console.log("no peers (ops peer add <host[:port]>)");
    m.peers.forEach((p: string) => console.log(p));
  } else die("usage: ops peer add|rm|list|secret");
}

// Starts ops serve in the background when this machine has peers and nothing listens on the peer port yet.
async function ensureServe(): Promise<string | null> {
  const m = machineInfo();
  if (!m?.peers?.length || process.env.OPS_NO_SERVE === "1") return null;
  if (await portOpen(PEER_PORT)) return null;
  mkdirSync(HOME_OPS, { recursive: true });
  const log = join(HOME_OPS, "serve.log");
  const fd = openSync(log, "a");
  const [exe, ...pre] = selfCommand();
  const child = spawn(exe, [...pre, "serve"], { detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
  child.unref();
  return `serve started in the background (pid ${child.pid}), log ${log}`;
}

// Serves this machine's rows to peers and pulls from them every few seconds.
async function cmdServe(args: string[]) {
  if (args[0] === "install" || args[0] === "uninstall") return serveAutostart(args[0] === "install");
  const port = Number(flag(args, "--port") ?? PEER_PORT);
  const host = flag(args, "--host") ?? "0.0.0.0";
  const every = Number(flag(args, "--every") ?? 5);
  const m = machineInfo() ?? die("run ops machine init first");
  const secret = fleetSecret(m);
  Bun.serve({
    port, hostname: host,
    async fetch(r) {
      const url = new URL(r.url);
      const sec = machineInfo()?.fleetSecret ?? secret;
      const headers = { "x-ops-machine": m.name };
      if (url.pathname === "/ops/v2/hello") return new Response(`ops ${VERSION}\n`, { headers });
      if (url.pathname !== "/ops/v2/rows") return new Response("not found\n", { status: 404 });
      if (!authOk(sec, r.headers.get("x-ops-auth"), r.method, url.pathname + url.search)) return new Response("fleet secret required\n", { status: 401 });
      try {
        if (r.method === "GET") {
          const since = Number(url.searchParams.get("since") ?? -1);
          const d = db();
          // Read the seq and the rows in one snapshot so nothing falls between the two.
          const [seq, rows] = d.transaction(() => [seqNow(), exportRows(since)] as const)();
          return new Response(seal(sec, rows), { headers: { ...headers, "content-type": "application/octet-stream", "x-ops-seq": String(seq) } });
        }
        if (r.method === "POST") {
          const n = await takeRows(unseal(sec, new Uint8Array(await r.arrayBuffer())));
          return new Response(seal(sec, `${n} rows taken\n`), { headers });
        }
      } catch {
        return new Response("bad request\n", { status: 400 });
      }
      return new Response("method\n", { status: 405 });
    },
  });
  console.log(`serve: ${m.name} on ${host}:${port}, syncing ${(m.peers ?? []).length} peer(s) every ${every}s`);
  for (;;) {
    const cur = machineInfo() ?? m;
    for (const p of cur.peers ?? []) {
      const line = await syncPeer(cur, p);
      if (!/ 0 rows in, 0 rows taken/.test(line)) console.log(`${now().slice(11, 19)} ${line}`);
    }
    await Bun.sleep(every * 1000);
  }
}

// Start ops serve at login, hidden: a Startup-folder script on Windows, a LaunchAgent on macOS, a systemd user unit on Linux.
function serveAutostart(on: boolean) {
  const cmd = [...selfCommand(), "serve"];
  const os = platform();
  if (os === "win32") {
    const f = join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "ops-serve.vbs");
    if (!on) { rmSync(f, { force: true }); return console.log("serve: no longer starts at login"); }
    const line = cmd.map((c) => `""${c}""`).join(" ");
    writeFileSync(f, `CreateObject("WScript.Shell").Run "${line}", 0, False\r\n`);
    return console.log(`serve: starts hidden at login (${f})`);
  }
  if (os === "darwin") {
    const f = join(homedir(), "Library", "LaunchAgents", "ops.serve.plist");
    if (!on) { spawnSync("launchctl", ["unload", "-w", f], { stdio: "ignore" }); rmSync(f, { force: true }); return console.log("serve: no longer starts at login"); }
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ops.serve</string>
<key>ProgramArguments</key><array>${cmd.map((c) => `<string>${esc(c)}</string>`).join("")}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${esc(join(HOME_OPS, "serve.log"))}</string>
<key>StandardErrorPath</key><string>${esc(join(HOME_OPS, "serve.log"))}</string>
</dict></plist>
`);
    spawnSync("launchctl", ["load", "-w", f], { stdio: "ignore" });
    return console.log(`serve: starts at login (${f})`);
  }
  const f = join(homedir(), ".config", "systemd", "user", "ops-serve.service");
  if (!on) { spawnSync("systemctl", ["--user", "disable", "--now", "ops-serve"], { stdio: "ignore" }); rmSync(f, { force: true }); return console.log("serve: no longer starts at login"); }
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, `[Unit]\nDescription=ops peer sync\n\n[Service]\nExecStart=${cmd.map((c) => (/\s/.test(c) ? `"${c}"` : c)).join(" ")}\nRestart=always\n\n[Install]\nWantedBy=default.target\n`);
  const r = spawnSync("systemctl", ["--user", "enable", "--now", "ops-serve"], { encoding: "utf8" });
  console.log(r.status === 0 ? `serve: starts at login (${f})` : `serve: wrote ${f}; enable it with systemctl --user enable --now ops-serve`);
}

// ---------- MCP: ops as tools inside any Claude Code session ----------

function claimName(base: string): string {
  const d = db();
  base = base.toLowerCase().replace(/[^\w.-]+/g, "-") || "session";
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    const row = d.query("SELECT pid FROM sessions WHERE name = ?").get(name) as any;
    if (!row || row.pid === process.pid || !alive(row.pid)) {
      // Claude Code's own session id lets its hooks find this ops session.
      d.query("INSERT OR REPLACE INTO sessions(name, pid, cwd, started_at, claude_session) VALUES(?, ?, ?, ?, ?)")
        .run(name, process.pid, process.cwd(), now(), process.env.CLAUDE_CODE_SESSION_ID ?? null);
      return name;
    }
  }
}

function liveSessions(): any[] {
  return (db().query("SELECT * FROM sessions ORDER BY started_at").all() as any[]).filter((s) => alive(s.pid));
}

const MCP_INSTRUCTIONS = `ops connects this Claude Code session with the other sessions on this machine (and on peer machines).
You have a session name (see whoami); other sessions send to it. Use these tools yourself; the user does not type ops commands.
- At the start of work, call context. When you start or switch a task, call state_set.
- To hand work to another session, call send with a pointer (a file path, branch or commit) and one line, not a log.
- When you are waiting on another session or the user, call watch with background: true and run the line it returns with your shell tool in the background; you are woken when something arrives and can keep working meanwhile. (watch without background blocks until then.)
- Messages and answers that arrive while you work are also added when your turn ends or the user types.
- status gives the whole picture: live sessions, other machines, open asks, recent events.
- Questions and approvals for the user go through ask, never through send. The user answers in whichever session they are typing in.
- Open asks from any session are added to your context when the user types. Mention them. When the user answers one in their own words ("yes to #4", "merge it"), call answer with what they said. Never answer an ask on your own judgment.
- Shared facts across sessions: mem_get / mem_set. Landings and gate results: event.
- To start another session: if the app you run in gives you a tool that opens terminal tabs or shells, call open with print: true and run the line it returns in a new tab from that tool. Otherwise call open.
Code: to find your way around a codebase, use the ops code tools before reading files. find_symbol, who_calls and explain_module answer from an index of committed TS/JS (and .md headings) and return file:line ranges; search_concept finds code by meaning. grep (ripgrep, grouped and capped) and files cover everything else, including uncommitted edits. Then Read only the line ranges they return, with offset and limit. Do not run find, ls -R or whole-file reads to explore. Each tool takes root for a folder other than the project.`;

const S = (props: Record<string, any> = {}, required: string[] = []) => ({ type: "object", properties: props, required });
const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const bool = (description: string) => ({ type: "boolean", description });

const SCOPE = { type: "string", enum: ["worktree", "repo", "all"], description: "worktree (default), every worktree of this repo, or every indexed repo" };
const ROOT_ARG = str("folder to work in; default the project");
const codeOpts = (a: any) => [...(a.scope ? ["--scope", a.scope] : []), ...(a.n ? ["-n", String(a.n)] : []), ...(a.root ? ["--root", a.root] : [])];

const TOOLS: { name: string; description: string; inputSchema: any; argv: (a: any) => string[] | Promise<string[]> }[] = [
  { name: "whoami", description: "This session's name and the other live sessions.", inputSchema: S(), argv: () => ["__whoami"] },
  { name: "rename", description: "Change this session's name (others send to it by name).", inputSchema: S({ name: str("new name") }, ["name"]), argv: (a) => ["__rename", a.name] },
  { name: "context", description: "Everything this session should know now: state, unread inbox, its asks, other sessions.", inputSchema: S(), argv: () => ["context"] },
  { name: "state_set", description: "Say what this session is working on.", inputSchema: S({ task: str("one line"), blocked_on: str("what you wait for, if anything"), area: str("optional area") }, ["task"]),
    argv: (a) => ["state", "set", a.task, ...(a.blocked_on ? ["--blocked-on", a.blocked_on] : []), ...(a.area ? ["--area", a.area] : [])] },
  { name: "state_get", description: "What sessions are working on. No args: all.", inputSchema: S({ session: str("one session name") }), argv: (a) => ["state", "get", a.session ?? "--all"] },
  { name: "send", description: "Send a message to another session: a pointer plus one line.", inputSchema: S({ to: str("session name"), kind: { type: "string", enum: KINDS }, ref: str("file, branch or commit; optional"), body: str("one line") }, ["to", "kind"]),
    argv: (a) => ["send", a.to, a.kind, a.ref || "-", ...(a.body ? [a.body] : [])] },
  { name: "inbox", description: "Unread messages for this session; marks them read unless peek.", inputSchema: S({ peek: bool("leave unread") }), argv: (a) => ["inbox", ...(a.peek ? ["--peek"] : [])] },
  { name: "watch", description: "Wait until a message, an answer to one of your asks, or (with events) an event arrives. Use instead of polling. With background: returns a command to run in the background with your shell tool; it exits, waking you, when something arrives.", inputSchema: S({ timeout_s: num("default 300, max 1800; background default 3600"), events: bool("also wake on events"), background: bool("return a background command instead of blocking") }),
    argv: (a) => a.background ? ["__watchbg", String(Number(a.timeout_s ?? 3600)), a.events ? "1" : ""] : ["__watch", String(Math.min(Number(a.timeout_s ?? 300), 1800)), a.events ? "1" : ""] },
  { name: "status", description: "Everything at a glance: live sessions here, sessions on other machines, open asks, recent events.", inputSchema: S(), argv: () => ["status"] },
  { name: "ask", description: "Ask the user a question or for an approval. They answer with ops answer.", inputSchema: S({ question: str("the question") }, ["question"]), argv: (a) => ["ask", a.question] },
  { name: "asks", description: "Open asks (all: closed ones too).", inputSchema: S({ all: bool("include closed") }), argv: (a) => ["asks", ...(a.all ? ["--all"] : [])] },
  { name: "answer", description: "Close an ask with the user's answer. Call it only when the user gave that answer in this conversation; pass their words. Never decide an ask yourself.", inputSchema: S({ id: num("ask id"), answer: str("the user's answer, in their words") }, ["id", "answer"]), argv: (a) => ["answer", String(a.id), a.answer] },
  { name: "mem_get", description: "Shared memory: one key, or all keys.", inputSchema: S({ key: str("key") }), argv: (a) => ["mem", "get", ...(a.key ? [a.key] : [])] },
  { name: "mem_set", description: "Set a shared memory key.", inputSchema: S({ key: str("key"), value: str("value") }, ["key", "value"]), argv: (a) => ["mem", "set", a.key, a.value] },
  { name: "event", description: "Record an event (landed, deployed, gate passed...).", inputSchema: S({ kind: str("kind"), ref: str("what it refers to") }, ["kind"]), argv: (a) => ["event", a.kind, ...(a.ref ? [a.ref] : [])] },
  { name: "events", description: "Recent events.", inputSchema: S({ since: num("after this id") }), argv: (a) => ["events", ...(a.since ? ["--since", String(a.since)] : [])] },
  { name: "open", description: "Start another Claude Code session with a name and an optional first prompt: a tmux window, Windows Terminal tab or terminal window. Inside an app that has its own tab tool, or with print, it returns the command line to run in a tab you open with that tool.", inputSchema: S({ name: str("session name"), project: str("project slug"), dir: str("folder"), prompt: str("first prompt"), print: bool("only return the command line, to run in a tab you open yourself"), window: bool("open an OS terminal window even inside a host app") }, ["name"]),
    argv: (a) => ["open", a.name, ...(a.window ? ["--window"] : []), ...(a.print ? ["--print"] : []), ...(a.project ? ["--project", a.project] : []), ...(a.dir ? ["--in", a.dir] : []), ...(a.prompt ? [a.prompt] : [])] },
  { name: "up", description: "Start this project's services from ops.json.", inputSchema: S({ project: str("slug; default: this folder") }), argv: (a) => ["up", ...(a.project ? [a.project] : [])] },
  { name: "ps", description: "Status of this project's services.", inputSchema: S({ project: str("slug") }), argv: (a) => ["ps", ...(a.project ? [a.project] : [])] },
  { name: "down", description: "Stop services ops started.", inputSchema: S({ project: str("slug") }), argv: (a) => ["down", ...(a.project ? [a.project] : [])] },
  { name: "model", description: "Run a local model on a prompt file; returns the output file path.", inputSchema: S({ name: str("model name"), prompt_file: str("path") }, ["name", "prompt_file"]), argv: (a) => ["model", a.name, a.prompt_file] },
  { name: "sync", description: "Sync with peer machines and the shared folder now.", inputSchema: S(), argv: () => ["sync"] },
  { name: "find_symbol", description: "Where a function, class, method, interface, type, enum or module constant is defined: file:start-end, exported or not, how many files reference it, a one-line file summary. Exact name first, then substring. TS/JS at committed HEAD.", inputSchema: S({ name: str("symbol name"), kind: { type: "string", enum: ["function", "class", "method", "interface", "type", "enum", "const"] }, scope: SCOPE, n: num("max results, default 20"), root: ROOT_ARG }, ["name"]),
    argv: (a) => ["code", "find", a.name, ...(a.kind ? ["--kind", a.kind] : []), ...codeOpts(a)] },
  { name: "who_calls", description: "Call sites of a function or method (name or Owner.method), grouped by file with the calling function and line, and how each file gets it (import or local def). Name match, no type resolution.", inputSchema: S({ symbol: str("name or Owner.method"), scope: SCOPE, n: num("max call sites, default 40"), root: ROOT_ARG }, ["symbol"]),
    argv: (a) => ["code", "calls", a.symbol, ...codeOpts(a)] },
  { name: "explain_module", description: "A file: summary, exports, top-level defs with line ranges, imports, and which files import it. A folder: its indexed files with one-line summaries. Use before reading a file.", inputSchema: S({ path: str("file or folder, relative to the project"), root: ROOT_ARG }, ["path"]),
    argv: (a) => ["code", "explain", a.path, ...codeOpts(a)] },
  { name: "search_concept", description: "Find code by what it does, in plain words. Uses embeddings when a local embedding model is up, else matches paths, header comments and exported names.", inputSchema: S({ query: str("what you are looking for"), scope: SCOPE, n: num("max results, default 10"), root: ROOT_ARG }, ["query"]),
    argv: (a) => ["code", "search", a.query, ...codeOpts(a)] },
  { name: "recent_changes", description: "Recent commits touching a file or folder, with the line ranges each changed.", inputSchema: S({ path: str("file or folder; default the whole project"), n: num("commits, default 10"), root: ROOT_ARG }),
    argv: (a) => ["code", "changes", a.path || ".", ...codeOpts(a)] },
  { name: "grep", description: "Search file contents with ripgrep (respects .gitignore; sees uncommitted edits). Output is grouped per file with line numbers and capped, so prefer it to running rg or grep yourself.", inputSchema: S({ pattern: str("regex (or literal with fixed)"), path: str("folder or file to search; default the project"), glob: str("file filter, e.g. *.ts or src/**/*.go"), fixed: bool("literal string, not regex"), ignore_case: bool("case-insensitive (default: smart case)"), context: num("lines of context, 0-5"), n: num("max matching lines shown, default 100"), root: ROOT_ARG }, ["pattern"]),
    argv: (a) => ["code", "grep", a.pattern, ...(a.path ? [a.path] : []), ...(a.glob ? ["--glob", a.glob] : []), ...(a.fixed ? ["-F"] : []), ...(a.ignore_case ? ["-i"] : []), ...(a.context ? ["-C", String(a.context)] : []), ...codeOpts(a)] },
  { name: "files", description: "List files (respects .gitignore), grouped by folder. Use instead of find or ls -R.", inputSchema: S({ glob: str("filter, e.g. *.test.ts or docs/**"), path: str("folder; default the project"), n: num("max files, default 400"), root: ROOT_ARG }),
    argv: (a) => ["code", "files", ...(a.glob ? [a.glob] : []), ...(a.path ? ["--in", a.path] : []), ...codeOpts(a)] },
];

async function capture(fn: () => any): Promise<{ text: string; isError: boolean }> {
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: any[]) => { out.push(a.map(String).join(" ")); };
  try { await fn(); return { text: out.join("\n") || "ok", isError: false }; }
  catch (e: any) { return { text: [...out, e instanceof OpsError ? `error: ${e.message}` : `error: ${e?.stack ?? e}`].join("\n"), isError: true }; }
  finally { console.log = log; }
}

async function cmdMcp(args: string[]) {
  if (args[0] === "install") return mcpInstall(args.slice(1));
  MCP = true;
  const send = (msg: any) => process.stdout.write(JSON.stringify(msg) + "\n");
  // Never let a stray log corrupt the protocol stream.
  console.log = (...a: any[]) => console.error(...a);
  TAB_OVERRIDE = claimName(process.env.OPS_TAB?.trim() || me());
  ensureServe().catch(() => {});
  const release = () => { try { db().query("DELETE FROM sessions WHERE name = ? AND pid = ?").run(TAB_OVERRIDE!, process.pid); } catch {} };
  process.on("exit", release);
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  let chain = Promise.resolve();
  const handle = async (msg: any) => {
    const { id, method, params } = msg;
    const reply = (result: any) => id !== undefined && send({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "ops", version: VERSION },
      instructions: MCP_INSTRUCTIONS,
    });
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (method === "tools/call") {
      const t = TOOLS.find((t) => t.name === params?.name);
      if (!t) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
      const argv = await t.argv(params?.arguments ?? {});
      let r: { text: string; isError: boolean };
      if (argv[0] === "__watch") {
        const lines = await watchLines(me(), Number(argv[1]), argv[2] === "1");
        r = { text: lines ? lines.join("\n") : "nothing new before the timeout", isError: false };
      } else if (argv[0] === "__watchbg") {
        const line = [...selfCommand(), "watch", "--as", me(), "--timeout", argv[1], ...(argv[2] === "1" ? ["--events"] : [])]
          .map((c) => (/[\s\\]/.test(c) ? `"${c.replace(/\\/g, "/")}"` : c)).join(" ");
        r = { text: `Run this with your shell tool in the background (run_in_background); when it exits, its output is what arrived:\n${line}`, isError: false };
      } else if (argv[0] === "__whoami") {
        r = { text: [`you are ${me()} (cwd ${process.cwd()})`, ...liveSessions().filter((s) => s.name !== me()).map((s) => `other session: ${s.name} in ${s.cwd}`)].join("\n"), isError: false };
      } else if (argv[0] === "__rename") {
        r = await capture(() => {
          const want = String(argv[1] ?? "").trim();
          if (!/^[\w.-]+$/.test(want)) die("name: letters, digits, . _ -");
          const row = db().query("SELECT pid FROM sessions WHERE name = ?").get(want) as any;
          if (row && row.pid !== process.pid && alive(row.pid)) die(`${want} is taken by a live session`);
          release();
          TAB_OVERRIDE = claimName(want);
          console.log(`you are now ${TAB_OVERRIDE}`);
        });
      } else r = await capture(() => dispatch(argv[0], argv.slice(1)));
      return reply({ content: [{ type: "text", text: r.text }], isError: r.isError });
    }
    if (id !== undefined && !method?.startsWith("notifications/")) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `no method ${method}` } });
  };
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      // watch can block for minutes; run it beside the queue so other calls still answer.
      if (msg.method === "tools/call" && msg.params?.name === "watch") handle(msg).catch((e) => console.error(e));
      else chain = chain.then(() => handle(msg)).catch((e) => console.error(e));
    }
  }
  await chain;
  process.exit(0);
}

function selfCommand(): string[] {
  return FROM_SOURCE ? [process.execPath, join(OPS_DIR, "src", "ops.ts")] : [process.execPath];
}

function mcpInstall(args: string[]) {
  const scope = flag(args, "--scope") ?? "user";
  const cmd = [...selfCommand(), "mcp"];
  const shell = platform() === "win32";
  spawnSync("claude", ["mcp", "remove", "-s", scope, "ops"], { stdio: "ignore", shell });
  const r = spawnSync("claude", ["mcp", "add", "-s", scope, "ops", "--", ...cmd], { encoding: "utf8", shell });
  if (r.status !== 0) {
    console.log(`mcp: could not run claude (${one(r.stderr || r.error?.message || "not found")}); add it yourself:`);
    console.log(`  claude mcp add -s ${scope} ops -- ${cmd.map((c) => (/\s/.test(c) ? `"${c}"` : c)).join(" ")}`);
    return;
  }
  console.log(`mcp: ops registered for every Claude Code session (${scope} scope); new sessions get the ops tools`);
  installPromptHook(scope);
}

const settingsFile = (scope: string) => scope === "user" ? join(homedir(), ".claude", "settings.json") : join(process.cwd(), ".claude", "settings.json");
const isOpsHook = (h: any) => typeof h?.command === "string" && / hook (prompt|stop)$/.test(h.command) && /ops/.test(h.command);

// Adds (or refreshes) ops's two Claude Code hooks, leaving every other setting alone:
// UserPromptSubmit (open asks and arrivals reach whichever session you type in) and Stop (arrivals keep a session going).
function installPromptHook(scope: string, remove = false) {
  const file = settingsFile(scope);
  const command = (kind: string) => [...selfCommand(), "hook", kind].map((c) => `"${c.replace(/\\/g, "/")}"`).join(" ");
  let cfg: any = {};
  if (existsSync(file)) {
    try { cfg = JSON.parse(readFileSync(file, "utf8")); } catch {
      console.log(`hook: ${file} is not valid JSON; left it alone.${remove ? "" : ` Add a UserPromptSubmit hook running: ${command("prompt")}`}`);
      return;
    }
  } else if (remove) return;
  const before = JSON.stringify(cfg);
  cfg.hooks ??= {};
  for (const [event, kind] of [["UserPromptSubmit", "prompt"], ["Stop", "stop"]]) {
    const groups = (cfg.hooks[event] ?? [])
      .map((g: any) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOpsHook(h)) }))
      .filter((g: any) => g.hooks.length);
    if (!remove) groups.push({ hooks: [{ type: "command", command: command(kind), timeout: 10 }] });
    if (groups.length) cfg.hooks[event] = groups; else delete cfg.hooks[event];
  }
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  if (remove && JSON.stringify(cfg) === before) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  console.log(remove ? `hook: ops hooks removed (${scope} settings)` : `hook: asks and messages now reach whichever session you type in, and wake a session that ends its turn (${scope} settings)`);
}

// ---------- status: the whole picture in one call ----------

async function cmdStatus() {
  const d = db();
  const out: string[] = [];
  const live = liveSessions();
  out.push(`## sessions on ${myMachine()} (${live.length} live)`);
  for (const s of live) {
    const t = d.query("SELECT * FROM tabs WHERE name = ?").get(s.name) as any;
    const unread = (d.query(`SELECT COUNT(*) AS n FROM messages WHERE ${FOR_ME} AND read_at IS NULL`).get(s.name, myMachine()) as any).n;
    out.push(`${s.name}: ${t?.task ?? "-"}${t?.blocked_on ? ` [blocked on ${t.blocked_on}]` : ""}${unread ? ` (${unread} unread)` : ""}  ${s.cwd ?? ""}`);
  }
  const day = new Date(Date.now() - 864e5).toISOString();
  const away = d.query("SELECT * FROM tabs WHERE machine IS NOT NULL AND machine != ? AND updated_at > ? ORDER BY machine, updated_at DESC").all(myMachine(), day) as any[];
  if (away.length) { out.push("## other machines (last 24h)"); away.forEach((t) => out.push(fmtTab(t))); }
  const asks = d.query("SELECT * FROM asks WHERE status = 'open' ORDER BY id").all() as any[];
  out.push(`## open asks (${asks.length})`);
  asks.forEach((a) => out.push(`#${a.id} from ${a.from_tab}: ${one(a.question)}`));
  const ev = d.query("SELECT * FROM events ORDER BY id DESC LIMIT 5").all() as any[];
  if (ev.length) { out.push("## recent events"); ev.reverse().forEach((e) => out.push(fmtEvent(e))); }
  const m = machineInfo();
  if (m?.peers?.length) out.push(`peers: ${m.peers.length}, serve ${(await portOpen(PEER_PORT)) ? "running" : "not running"}`);
  console.log(out.join("\n"));
}

// ---------- update and uninstall ----------

const BASE = () => (process.env.OPS_BASE || "https://ops.vlerp.dev").replace(/\/$/, "");
function platformFile(): string {
  const os = platform(), arch = process.arch;
  if (os === "win32") return "ops-windows-x64.exe";
  if (os === "darwin") return arch === "arm64" ? "ops-darwin-arm64" : "ops-darwin-x64";
  return "ops-linux-x64";
}
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// A source install (OPS_SOURCE=1 at install time, or any checkout): fast-forward it and refresh dependencies.
function updateSource(args: string[]) {
  const git = (...a: string[]) => spawnSync("git", ["-C", OPS_DIR, ...a], { encoding: "utf8" });
  if (git("rev-parse", "--is-inside-work-tree").status !== 0) return console.log(`update: ${OPS_DIR} is not a git checkout; update it yourself`);
  if (git("fetch", "-q").status !== 0) die("update: git fetch failed");
  const behind = Number(git("rev-list", "--count", "HEAD..@{u}").stdout.trim() || 0);
  if (!behind) return console.log(`update: up to date (ops ${VERSION}, source checkout ${OPS_DIR})`);
  if (args.includes("--check")) return console.log(`update: ${behind} new commit(s) upstream; ops update pulls them into ${OPS_DIR}`);
  const pull = git("pull", "-q", "--ff-only");
  if (pull.status !== 0) die(`update: git pull --ff-only failed in ${OPS_DIR} (local changes or diverged history): ${one(pull.stderr)}`);
  spawnSync(process.execPath, ["install", "--frozen-lockfile"], { cwd: OPS_DIR, stdio: "ignore" });
  const v = spawnSync(process.execPath, [join(OPS_DIR, "src", "ops.ts"), "version"], { encoding: "utf8" }).stdout.trim();
  console.log(`update: pulled ${behind} commit(s); ops ${v || "?"} (restart Claude Code sessions to load it)`);
}

async function cmdUpdate(args: string[]) {
  if (FROM_SOURCE) return updateSource(args);
  const file = platformFile();
  const exe = process.execPath;
  let sums: string;
  try {
    const r = await fetch(`${BASE()}/SHA256SUMS`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) die(`update: SHA256SUMS ${r.status}`);
    sums = await r.text();
  } catch (e: any) { if (e instanceof OpsError) throw e; die(`update: cannot reach ${BASE()} (${e.message})`); }
  const want = sums.split("\n").map((l) => l.trim().split(/\s+\*?/)).find((p) => p[1] === file)?.[0];
  if (!want) die(`update: no ${file} in SHA256SUMS`);
  if (sha256(readFileSync(exe)) === want) return console.log(`update: up to date (ops ${VERSION})`);
  const published = await fetch(`${BASE()}/VERSION`, { signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.text() : ""), () => "");
  if (args.includes("--check")) return console.log(`update: ops ${published.trim() || "(another build)"} is published, this is ${VERSION}; ops update installs it`);
  const bin = new Uint8Array(await (await fetch(`${BASE()}/dl/${file}`, { signal: AbortSignal.timeout(300000) })).arrayBuffer());
  if (sha256(bin) !== want) die("update: download does not match SHA256SUMS; kept the current ops");
  const fresh = `${exe}.new`;
  writeFileSync(fresh, bin);
  if (platform() === "win32") {
    // A running exe cannot be overwritten on Windows, but it can be renamed out of the way.
    try { rmSync(`${exe}.old`, { force: true }); } catch {}
    renameSync(exe, `${exe}.old`);
    renameSync(fresh, exe);
  } else {
    chmodSync(fresh, 0o755);
    renameSync(fresh, exe);
  }
  const v = spawnSync(exe, ["version"], { encoding: "utf8" }).stdout.trim();
  console.log(`update: ops ${VERSION} -> ${v || "new"} at ${exe}; running sessions pick it up when Claude Code restarts them`);
}

function cmdUninstall(args: string[]) {
  const purge = args.includes("--purge");
  const shell = platform() === "win32";
  for (const scope of ["user", "project"]) {
    spawnSync("claude", ["mcp", "remove", "-s", scope, "ops"], { stdio: "ignore", shell });
    installPromptHook(scope, true);
  }
  console.log("uninstall: ops is no longer registered with Claude Code");
  serveAutostart(false);
  if (purge) { rmSync(HOME_OPS, { recursive: true, force: true }); console.log(`uninstall: removed ${HOME_OPS}`); }
  else console.log(`uninstall: kept the store in ${HOME_OPS} (--purge removes it)`);
  console.log(FROM_SOURCE ? `uninstall: the source checkout ${OPS_DIR} is yours to delete` : `uninstall: delete the binary to finish: ${process.execPath}`);
}

const HELP = `ops ${VERSION}: coordination for Claude Code sessions. Usually Claude runs these through the MCP tools (ops mcp install).
  sessions   ops state set "<task>" [--blocked-on X]   ops state get [name|--all]   ops context
             ops send <session> <handoff|request|verdict|note> <ref|-> [body]   ops inbox [--peek]
             ops watch [--timeout S] [--events]        ops status        ops open <name> [--project slug|--in dir] [--print|--window] ["prompt"]
  user       ops ask "<question>"   ops asks [--all]   ops answer <id> "<answer>"   (or just answer in any Claude Code session)
  shared     ops mem get [key]      ops mem set <key> <value>   ops event <kind> [ref]   ops events [--since ID]
  projects   ops init <slug>   ops start <slug>   ops up|ps|down [slug] [--only name]   ops model <name> <prompt-file>
  machines   ops machine init [--name N] [--role R]   ops serve [--port 5299] | serve install|uninstall
             ops peer add|rm|list|secret   ops sync [--full]   ops join <shared-folder>   (send to name@machine)
  code       ops code find|calls|explain|search|changes|grep|files ...   ops code index|hooks install|status   (ops code help)
  claude     ops mcp install [--scope user|project]   ops mcp (the stdio server)   ops hook prompt|stop
  install    ops update [--check]   ops uninstall [--purge]   ops version
any command: --as <session> acts as that session
env: OPS_TAB (session name), OPS_DB (store, default ~/.ops/ops.db), OPS_ROOT (projects root), OPS_MODEL_URL, OPS_NOTIFY=0,
     OPS_CODE_DB (code index), OPS_EMBED_URL / OPS_EMBED_MODEL / OPS_EMBED=0 (embeddings), OPS_SUM_MODEL (file summaries)`;

async function dispatch(cmd: string | undefined, rest: string[]) {
  switch (cmd) {
    case "state": return cmdState(rest);
    case "send": return cmdSend(rest);
    case "inbox": return cmdInbox(rest);
    case "ask": return cmdAsk(rest);
    case "asks": return cmdAsks(rest);
    case "answer": return cmdAnswer(rest);
    case "mem": return cmdMem(rest);
    case "context": return cmdContext();
    case "init": return cmdInit(rest);
    case "machine": return cmdMachine(rest);
    case "start": return cmdStart(rest);
    case "event": return cmdEvent(rest);
    case "events": return cmdEvents(rest);
    case "watch": return cmdWatch(rest);
    case "up": return cmdUp(rest);
    case "ps": return cmdPs(rest);
    case "down": return cmdDown(rest);
    case "model": return cmdModel(rest);
    case "code": return cmdCode(rest, { home: HOME_OPS, self: selfCommand() }).catch((e) => { if (isCodeError(e)) die(e.message); throw e; });
    case "open": return cmdOpen(rest);
    case "join": return cmdJoin(rest);
    case "sync": return cmdSync(rest);
    case "peer": return cmdPeer(rest);
    case "serve": return cmdServe(rest);
    case "mcp": return cmdMcp(rest);
    case "hook": return cmdHook(rest);
    case "status": return cmdStatus();
    case "update": return cmdUpdate(rest);
    case "uninstall": return cmdUninstall(rest);
    case "version": case "--version": return console.log(VERSION);
    case undefined: case "help": case "-h": case "--help": return console.log(HELP);
    default: die(`unknown command ${cmd}; try ops help`);
  }
}

const argv = Bun.argv.slice(2);
const asAt = argv.indexOf("--as");
if (asAt >= 0) { TAB_OVERRIDE = argv[asAt + 1] || die("--as needs a session name"); argv.splice(asAt, 2); }
const [cmd, ...rest] = argv;
await dispatch(cmd, rest);
