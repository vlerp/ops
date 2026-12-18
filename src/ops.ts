#!/usr/bin/env bun
// ops: the studio coordination CLI (milestone 1). See docs/coordination-design.md.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { join, dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const OPS_DIR = resolve(dirname(import.meta.path), "..");
const DB_PATH = process.env.OPS_DB || join(homedir(), ".ops", "ops.db");
const ROOT = process.env.OPS_ROOT || join(homedir(), "bitbased");
// A source checkout has package.json beside src/; a compiled binary does not.
const FROM_SOURCE = existsSync(join(OPS_DIR, "package.json"));
const MACHINE_FILE = process.env.OPS_MACHINE_FILE || (FROM_SOURCE ? join(OPS_DIR, "machine.json") : join(homedir(), ".ops", "machine.json"));
const VERSION = "0.2.0";
const KINDS = ["handoff", "request", "verdict", "note"];

function die(msg: string, code = 1): never {
  console.error(`ops: ${msg}`);
  process.exit(code);
}

function me(): string {
  const t = process.env.OPS_TAB?.trim();
  if (!t) die("OPS_TAB is not set (the tab name)");
  return t;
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
  `);
  return (_db = d);
}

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
  if (process.stdin.isTTY) return "";
  return (await Bun.stdin.text()).trim();
}

// ---------- commands ----------

function cmdState(args: string[]) {
  const sub = args.shift();
  const tab = process.env.OPS_TAB?.trim();
  if (sub === "set") {
    const name = me();
    const blocked = flag(args, "--blocked-on") ?? null;
    const area = flag(args, "--area");
    const task = args.join(" ").trim();
    if (!task) die('usage: ops state set "<task>" [--blocked-on X] [--area A]');
    db().query(
      `INSERT INTO tabs(name, area, state, task, blocked_on, updated_at) VALUES(?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(name) DO UPDATE SET area = COALESCE(?2, area), state = ?3, task = ?4, blocked_on = ?5, updated_at = ?6`,
    ).run(name, area ?? null, blocked ? "blocked" : "working", task, blocked, now());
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
  return `${r.name}: ${r.task ?? "-"}${r.blocked_on ? ` [blocked on ${r.blocked_on}]` : ""} (${r.updated_at})`;
}

function cmdSend(args: string[]) {
  const from = me();
  const [to, kind, ref, ...rest] = args;
  if (!to || !kind) die("usage: ops send <tab> <kind> <ref> [body]");
  if (!KINDS.includes(kind)) die(`kind must be one of ${KINDS.join(", ")}`);
  const body = rest.join(" ").trim() || null;
  const r = db()
    .query("INSERT INTO messages(to_tab, from_tab, kind, ref, body, created_at) VALUES(?, ?, ?, ?, ?, ?) RETURNING id")
    .get(to, from, kind, ref && ref !== "-" ? ref : null, body, now()) as { id: number };
  console.log(`sent #${r.id} to ${to}`);
}

function fmtMsg(m: any) {
  return `#${m.id} ${m.from_tab} ${m.kind}${m.ref ? ` ${m.ref}` : ""}${m.body ? `: ${one(m.body)}` : ""}`;
}

function cmdInbox(args: string[]) {
  const tab = me();
  const since = flag(args, "--since");
  const peek = args.includes("--peek");
  const rows = (since !== undefined
    ? db().query("SELECT * FROM messages WHERE to_tab = ? AND id > ? ORDER BY id").all(tab, Number(since))
    : db().query("SELECT * FROM messages WHERE to_tab = ? AND read_at IS NULL ORDER BY id").all(tab)) as any[];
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
}

function cmdAsks(args: string[]) {
  const all = args.includes("--all");
  const rows = db()
    .query(`SELECT * FROM asks ${all ? "" : "WHERE status = 'open'"} ORDER BY id`)
    .all() as any[];
  if (!rows.length) return console.log(all ? "no asks" : "no open asks");
  for (const a of rows)
    console.log(`#${a.id} [${a.status}] ${a.from_tab}: ${one(a.question)}${a.answer ? ` => ${one(a.answer)}` : ""}`);
}

function cmdAnswer(args: string[]) {
  // Only the user (no OPS_TAB) or the producer closes asks.
  const tab = process.env.OPS_TAB?.trim();
  if (tab && tab !== "producer") die("only the user or the producer answers asks");
  const [id, ...rest] = args;
  const answer = rest.join(" ").trim();
  if (!id || !answer) die('usage: ops answer <id> "<answer>"');
  const r = db().query("UPDATE asks SET status = 'closed', answer = ? WHERE id = ? AND status = 'open'").run(answer, Number(id));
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
    ).run(key, value, process.env.OPS_TAB?.trim() || "user", now());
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
  const msgs = db().query("SELECT * FROM messages WHERE to_tab = ? AND read_at IS NULL ORDER BY id").all(tab) as any[];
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
    `# ${slug}\n\nCoordination goes through the \`ops\` CLI (set OPS_TAB to your tab name).\n- Start: read HANDOFF.md, then \`ops state set "<task>"\`.\n- Messages: \`ops send <tab> <kind> <ref> [body]\`, \`ops inbox\`. Pointers, not logs.\n- Questions for the user: \`ops ask "<question>"\`. Approvals never travel as messages.\n- Shared facts: \`ops mem get|set <key>\`.\nProject defaults live in ops.json.\n`,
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
  const tab = process.env.OPS_TAB?.trim();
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
    createdAt: now(),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  console.log(`machine: created ${m.name} (${m.os}, ${m.role}) at ${path}`);
}

const HELP = `ops ${VERSION}
  ops state set "<task>" [--blocked-on X]   ops state get [tab|--all]
  ops send <tab> <handoff|request|verdict|note> <ref|-> [body]
  ops inbox [--since ID] [--peek]
  ops ask "<question>"    ops asks [--all]    ops answer <id> "<answer>"  (user/producer)
  ops mem get [key]       ops mem set <key> <value>
  ops start <slug>        ops context             ops init <slug>     ops machine init [--name N] [--role R]
env: OPS_TAB (tab name), OPS_DB (store path, default ~/.ops/ops.db), OPS_ROOT (projects root)`;

const [cmd, ...rest] = Bun.argv.slice(2);
switch (cmd) {
  case "state": cmdState(rest); break;
  case "send": cmdSend(rest); break;
  case "inbox": cmdInbox(rest); break;
  case "ask": await cmdAsk(rest); break;
  case "asks": cmdAsks(rest); break;
  case "answer": cmdAnswer(rest); break;
  case "mem": await cmdMem(rest); break;
  case "context": cmdContext(); break;
  case "init": cmdInit(rest); break;
  case "machine": cmdMachine(rest); break;
  case "start": cmdStart(rest); break;
  case "version": case "--version": console.log(VERSION); break;
  case undefined: case "help": case "-h": case "--help": console.log(HELP); break;
  default: die(`unknown command ${cmd}; try ops help`);
}
