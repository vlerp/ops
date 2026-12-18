// ops code: a symbol index of every git worktree you work in, plus compact grep and file listing, so Claude reads
// line ranges instead of whole files. One SQLite file per machine (code.db beside ops.db, not synced). Facts are keyed
// by git blob sha: identical files across worktrees are parsed once; files(root, path, sha) maps each worktree's HEAD.
// TS/JS get symbols via tree-sitter (wasm embedded in the binary); .md files get their first heading. The index follows
// committed HEAD; grep covers the working tree.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync, appendFileSync, statSync, realpathSync } from "node:fs";
import { dirname, join, normalize, relative, isAbsolute, resolve } from "node:path";
import { setPriority } from "node:os";
import { createHash } from "node:crypto";
import { Parser, Language, type Node, type Tree } from "web-tree-sitter";
import coreWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import tsWasm from "tree-sitter-typescript/tree-sitter-typescript.wasm" with { type: "file" };
import tsxWasm from "tree-sitter-typescript/tree-sitter-tsx.wasm" with { type: "file" };

export type CodeEnv = { home: string; self: string[] };

const MAX_OUT = 6000;
const MAX_BYTES = 400_000;
export const INDEXED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|md)$/;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EMBED_URL = () => (process.env.OPS_EMBED_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const EMB_MODEL = () => process.env.OPS_EMBED_MODEL || "qwen3-embedding:0.6b";
const SUM_MODEL = () => process.env.OPS_SUM_MODEL || "";
const QUERY_PREFIX = "Instruct: Given a code search query, retrieve the most relevant code or docs\nQuery: ";
const CHUNK = 40, OVERLAP = 8;

class CodeError extends Error {}
const fail = (m: string): never => { throw new CodeError(m); };
export const isCodeError = (e: unknown) => e instanceof CodeError;

// ---------- store ----------

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY, sha TEXT UNIQUE NOT NULL, lang TEXT, lines INT, header TEXT,
  error TEXT, sum_line TEXT, sum_para TEXT, sum_model TEXT, emb_model TEXT);
CREATE TABLE IF NOT EXISTS defs (b INT, name TEXT, kind TEXT, line INT, end_line INT, exported INT, container TEXT);
CREATE INDEX IF NOT EXISTS defs_name ON defs(name);
CREATE INDEX IF NOT EXISTS defs_b ON defs(b);
CREATE TABLE IF NOT EXISTS calls (b INT, callee TEXT, full TEXT, line INT, caller TEXT);
CREATE INDEX IF NOT EXISTS calls_callee ON calls(callee);
CREATE INDEX IF NOT EXISTS calls_b ON calls(b);
CREATE TABLE IF NOT EXISTS refs (b INT, name TEXT, lines TEXT);
CREATE INDEX IF NOT EXISTS refs_name ON refs(name, b);
CREATE TABLE IF NOT EXISTS imports (b INT, source TEXT, name TEXT, alias TEXT, line INT);
CREATE INDEX IF NOT EXISTS imports_b ON imports(b);
CREATE INDEX IF NOT EXISTS imports_alias ON imports(alias);
CREATE TABLE IF NOT EXISTS exports (b INT, name TEXT, line INT);
CREATE INDEX IF NOT EXISTS exports_b ON exports(b);
CREATE TABLE IF NOT EXISTS chunks (b INT, line INT, vec BLOB);
CREATE INDEX IF NOT EXISTS chunks_b ON chunks(b);
CREATE TABLE IF NOT EXISTS roots (root TEXT PRIMARY KEY, repo TEXT, head TEXT, indexed_at INT);
CREATE TABLE IF NOT EXISTS files (root TEXT, path TEXT, sha TEXT, PRIMARY KEY (root, path));
CREATE INDEX IF NOT EXISTS files_sha ON files(sha);
`;
const FACT_TABLES = ["defs", "calls", "refs", "imports", "exports", "chunks"];

let DB: Database | null = null;
let HOME = "";
const dbPath = () => process.env.OPS_CODE_DB || join(HOME, "code.db");
function cdb(): Database {
  if (DB) return DB;
  mkdirSync(dirname(dbPath()), { recursive: true });
  DB = new Database(dbPath(), { create: true });
  DB.exec("PRAGMA busy_timeout = 30000;");
  DB.exec(SCHEMA);
  return DB;
}

// ---------- git ----------

function git(root: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = Bun.spawnSync(["git", "-C", root, "-c", "core.quotepath=off", ...args], { windowsHide: true, stdin: "ignore" });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() };
}
export function normRoot(p: string): string {
  let s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(s)) s = s[0]!.toLowerCase() + s.slice(1);
  return s;
}
function toplevel(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok ? normRoot(r.out.trim()) : null;
}
function repoId(root: string): string {
  let p = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out.trim();
  try { p = realpathSync(p); } catch {}
  return normRoot(p);
}

type Entry = { path: string; sha: string };
function lsTree(root: string, paths?: string[]): Entry[] {
  const args = ["--literal-pathspecs", "ls-tree", "-r", "-z", "HEAD"];
  const r = git(root, paths ? [...args, "--", ...paths] : args);
  if (!r.ok) return [];
  const out: Entry[] = [];
  for (const rec of r.out.split("\0")) {
    const m = rec.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/s);
    if (m && INDEXED.test(m[2]!)) out.push({ sha: m[1]!, path: m[2]! });
  }
  return out;
}
function readBlobs(root: string, shas: string[]): Map<string, string> {
  const res = new Map<string, string>();
  if (!shas.length) return res;
  const r = Bun.spawnSync(["git", "-C", root, "cat-file", "--batch"], { stdin: Buffer.from(shas.join("\n") + "\n"), windowsHide: true });
  const buf = r.stdout;
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    if (nl < 0) break;
    const head = buf.subarray(i, nl).toString().split(" ");
    if (head[1] === "missing") { i = nl + 1; continue; }
    const size = Number(head[2]);
    if (size <= MAX_BYTES) res.set(head[0]!, buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    i = nl + 1 + size + 1;
  }
  return res;
}

// ---------- symbols (tree-sitter) ----------

type Def = { name: string; kind: string; line: number; end: number; exported: boolean; container: string };
type Facts = {
  lang: string; lines: number; header: string; defs: Def[];
  calls: { callee: string; full: string; line: number; caller: string }[];
  refs: { name: string; line: number }[];
  imports: { source: string; name: string; alias: string; line: number }[];
  exports: { name: string; line: number }[];
};

let parsers: { ts: Parser; tsx: Parser } | null = null;
const fileBytes = async (p: string) => new Uint8Array(await Bun.file(p).arrayBuffer());
async function initParsers() {
  if (parsers) return;
  await Parser.init({ wasmBinary: await fileBytes(coreWasm) } as any);
  const [ts, tsx] = await Promise.all([Language.load(await fileBytes(tsWasm)), Language.load(await fileBytes(tsxWasm))]);
  const a = new Parser(), b = new Parser();
  a.setLanguage(ts); b.setLanguage(tsx);
  parsers = { ts: a, tsx: b };
}

export function headerLine(src: string): string {
  const m = src.replace(/^#!.*\n/, "").match(/^\s*(?:\/\/[^\n]*\n?)+|^\s*\/\*[\s\S]*?\*\//);
  if (!m) return "";
  return m[0].replace(/^\s*\/\*\*?|\*\/\s*$/g, "").split("\n")
    .map((l) => l.replace(/^\s*(\/\/+|\*)\s?/, "").trim()).filter(Boolean).join(" ").slice(0, 160);
}

const DEF_KIND: Record<string, string> = {
  function_declaration: "function", generator_function_declaration: "function", class_declaration: "class",
  abstract_class_declaration: "class", interface_declaration: "interface", type_alias_declaration: "type", enum_declaration: "enum",
};
const FN_VALUE = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const REF_TYPES = new Set(["identifier", "type_identifier", "property_identifier", "shorthand_property_identifier"]);
const oneLine = (s: string, n = 80) => s.replace(/\s+/g, " ").slice(0, n);
const strText = (n: Node | null) => (n && n.type === "string" ? n.text.slice(1, -1) : null);
function isModuleLevel(n: Node): boolean {
  let p = n.parent;
  if (p?.type === "export_statement") p = p.parent;
  return p?.type === "program";
}

export async function extract(path: string, src: string): Promise<Facts> {
  await initParsers();
  const tsx = /\.(tsx|jsx|js|mjs|cjs)$/.test(path);
  const tree: Tree | null = (tsx ? parsers!.tsx : parsers!.ts).parse(src);
  if (!tree) throw new Error("parse failed");
  const f: Facts = { lang: tsx ? "tsx" : "ts", lines: src.split("\n").length, header: headerLine(src), defs: [], calls: [], refs: [], imports: [], exports: [] };
  const nameNodes = new Set<number>();
  const refSeen = new Set<string>();
  const stack: { end: number; name: string }[] = [];
  const caller = () => stack[stack.length - 1]?.name ?? "<module>";
  const addDef = (n: Node, nameNode: Node | null, kind: string, name = nameNode?.text ?? "default") => {
    let exported = n.parent?.type === "export_statement";
    if (n.type === "variable_declarator") exported = n.parent?.parent?.type === "export_statement";
    const container = stack[stack.length - 1]?.name ?? "";
    if (nameNode) nameNodes.add(nameNode.startIndex);
    f.defs.push({ name, kind, line: n.startPosition.row + 1, end: n.endPosition.row + 1, exported, container });
    if (exported) f.exports.push({ name, line: n.startPosition.row + 1 });
    if (kind !== "const" && kind !== "type" && kind !== "interface") stack.push({ end: n.endIndex, name: container && kind === "method" ? `${container}.${name}` : name });
  };
  const visit = (n: Node) => {
    const t = n.type;
    const dk = DEF_KIND[t];
    if (dk) { const nm = n.childForFieldName("name"); addDef(n, nm, dk, nm?.text ?? "default"); return; }
    switch (t) {
      case "method_definition": { const nm = n.childForFieldName("name"); if (nm) addDef(n, nm, "method"); return; }
      case "public_field_definition": {
        const nm = n.childForFieldName("name"), v = n.childForFieldName("value");
        if (nm && v && FN_VALUE.has(v.type)) addDef(n, nm, "method");
        return;
      }
      case "variable_declarator": {
        const nm = n.childForFieldName("name"), v = n.childForFieldName("value");
        if (nm?.type !== "identifier") return;
        if (v && FN_VALUE.has(v.type)) addDef(n, nm, "function");
        else if (n.parent && isModuleLevel(n.parent)) addDef(n, nm, v?.type === "class" ? "class" : "const");
        return;
      }
      case "call_expression": {
        const fn = n.childForFieldName("function");
        if (!fn) return;
        const line = n.startPosition.row + 1;
        const arg0 = n.childForFieldName("arguments")?.namedChild(0) ?? null;
        if (fn.type === "import" || (fn.type === "identifier" && fn.text === "require")) {
          const s = strText(arg0);
          if (s) f.imports.push({ source: s, name: "*", alias: "", line });
          return;
        }
        if (fn.type === "identifier") f.calls.push({ callee: fn.text, full: fn.text, line, caller: caller() });
        else if (fn.type === "member_expression") {
          const p = fn.childForFieldName("property");
          if (p) f.calls.push({ callee: p.text, full: oneLine(fn.text), line, caller: caller() });
        }
        return;
      }
      case "new_expression": {
        const c = n.childForFieldName("constructor");
        if (c) {
          const callee = c.type === "member_expression" ? (c.childForFieldName("property")?.text ?? c.text) : c.text;
          f.calls.push({ callee: oneLine(callee, 60), full: `new ${oneLine(c.text)}`, line: n.startPosition.row + 1, caller: caller() });
        }
        return;
      }
      case "import_statement": {
        const source = strText(n.childForFieldName("source")) ?? "";
        const line = n.startPosition.row + 1;
        const clause = n.namedChildren.find((c) => c?.type === "import_clause");
        if (!clause) { f.imports.push({ source, name: "", alias: "", line }); return; }
        for (const c of clause.namedChildren) {
          if (!c) continue;
          if (c.type === "identifier") f.imports.push({ source, name: "default", alias: c.text, line });
          else if (c.type === "namespace_import") f.imports.push({ source, name: "*", alias: c.namedChild(0)?.text ?? "", line });
          else if (c.type === "named_imports")
            for (const s of c.namedChildren) {
              if (s?.type !== "import_specifier") continue;
              const name = s.childForFieldName("name")?.text ?? "";
              f.imports.push({ source, name, alias: s.childForFieldName("alias")?.text ?? name, line });
            }
        }
        return;
      }
      case "export_statement": {
        const line = n.startPosition.row + 1;
        const source = strText(n.childForFieldName("source"));
        const clause = n.namedChildren.find((c) => c?.type === "export_clause");
        if (clause)
          for (const s of clause.namedChildren) {
            if (s?.type !== "export_specifier") continue;
            const name = s.childForFieldName("name")?.text ?? "";
            const alias = s.childForFieldName("alias")?.text ?? name;
            f.exports.push({ name: alias, line });
            if (source) f.imports.push({ source, name, alias, line });
          }
        else if (source) { f.imports.push({ source, name: "*", alias: "", line }); f.exports.push({ name: "*", line }); }
        const v = n.childForFieldName("value");
        if (v && n.children.some((c) => c?.type === "default")) f.exports.push({ name: "default", line });
        return;
      }
    }
    if (REF_TYPES.has(t) && !nameNodes.has(n.startIndex)) {
      const line = n.startPosition.row + 1, k = `${n.text}\u0000${line}`;
      if (!refSeen.has(k)) { refSeen.add(k); f.refs.push({ name: n.text, line }); }
    }
  };
  const c = tree.walk();
  for (;;) {
    while (stack.length && c.startIndex >= stack[stack.length - 1]!.end) stack.pop();
    if (c.nodeIsNamed) visit(c.currentNode);
    if (c.gotoFirstChild()) continue;
    let up = false;
    while (!c.gotoNextSibling()) { if (!c.gotoParent()) { up = true; break; } }
    if (up) break;
  }
  c.delete();
  tree.delete();
  return f;
}

// ---------- indexer ----------

type IndexStats = { root: string; head: string; mode: "skip" | "changed" | "full"; paths: number; parsed: number; ms: number };

async function storeBlobs(db: Database, root: string, entries: Entry[]): Promise<number> {
  const have = db.prepare("SELECT 1 FROM blobs WHERE sha = ?");
  const todo = new Map<string, string>();
  for (const e of entries) if (!todo.has(e.sha) && !have.get(e.sha)) todo.set(e.sha, e.path);
  if (!todo.size) return 0;
  const insBlob = db.prepare("INSERT INTO blobs (sha, lang, lines, header, error) VALUES (?, ?, ?, ?, ?) RETURNING id");
  const insDef = db.prepare("INSERT INTO defs VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insCall = db.prepare("INSERT INTO calls VALUES (?, ?, ?, ?, ?)");
  const insRef = db.prepare("INSERT INTO refs VALUES (?, ?, ?)");
  const insImp = db.prepare("INSERT INTO imports VALUES (?, ?, ?, ?, ?)");
  const insExp = db.prepare("INSERT INTO exports VALUES (?, ?, ?)");
  const BATCH = 200;
  const list = [...todo];
  for (let b = 0; b < list.length; b += BATCH) {
    const part = list.slice(b, b + BATCH);
    const srcs = readBlobs(root, part.map(([sha]) => sha));
    const parsed: { sha: string; f?: Facts; src?: string; err?: string }[] = [];
    // parse outside the write transaction, so the lock is held only for the inserts
    for (const [sha, path] of part) {
      const src = srcs.get(sha);
      if (src === undefined) parsed.push({ sha, err: "too large or unreadable" });
      else if (!CODE.test(path)) parsed.push({ sha, src });
      else {
        try { parsed.push({ sha, f: await extract(path, src) }); }
        catch (e) { parsed.push({ sha, err: String(e) }); }
      }
    }
    db.transaction(() => {
      for (const p of parsed) {
        if (have.get(p.sha)) continue;
        if (p.f) {
          const f = p.f;
          const { id } = insBlob.get(p.sha, f.lang, f.lines, f.header, null) as { id: number };
          for (const d of f.defs) insDef.run(id, d.name, d.kind, d.line, d.end, d.exported ? 1 : 0, d.container);
          for (const c of f.calls) insCall.run(id, c.callee, c.full, c.line, c.caller);
          const byName = new Map<string, number[]>();
          for (const r of f.refs) (byName.get(r.name) ?? byName.set(r.name, []).get(r.name)!).push(r.line);
          for (const [name, ls] of byName) insRef.run(id, name, ls.join(","));
          for (const i of f.imports) insImp.run(id, i.source, i.name, i.alias, i.line);
          for (const x of f.exports) insExp.run(id, x.name, x.line);
        } else if (p.src !== undefined) {
          const h = p.src.match(/^#+\s+(.+)$/m)?.[1]?.trim().slice(0, 160) ?? "";
          insBlob.get(p.sha, "md", p.src.split("\n").length, h, null);
        } else insBlob.get(p.sha, null, 0, "", p.err ?? "error");
      }
    })();
  }
  return todo.size;
}

export async function indexRoot(dir: string, opts: { changed?: boolean } = {}): Promise<IndexStats> {
  const t0 = performance.now();
  const root = toplevel(dir) ?? fail(`not a git worktree: ${dir}`);
  const db = cdb();
  const head = git(root, ["rev-parse", "HEAD"]).out.trim();
  const prev = db.prepare("SELECT head FROM roots WHERE root = ?").get(root) as { head: string } | null;
  const done = (mode: IndexStats["mode"], paths: number, parsed: number): IndexStats => ({ root, head, mode, paths, parsed, ms: Math.round(performance.now() - t0) });
  if (!head) return done("skip", 0, 0);
  if (opts.changed && prev?.head === head) return done("skip", 0, 0);
  let entries: Entry[];
  let removed: string[];
  let mode: IndexStats["mode"] = "full";
  const diff = opts.changed && prev?.head ? git(root, ["diff", "--name-only", "-z", "--no-renames", prev.head, head]) : null;
  if (diff?.ok) {
    mode = "changed";
    const names = diff.out.split("\0").filter((p) => p && INDEXED.test(p));
    const want = new Set(names);
    entries = names.length ? (names.length > 500 ? lsTree(root).filter((e) => want.has(e.path)) : lsTree(root, names)) : [];
    const present = new Set(entries.map((e) => e.path));
    removed = names.filter((n) => !present.has(n));
  } else {
    entries = lsTree(root);
    const present = new Set(entries.map((e) => e.path));
    removed = (db.prepare("SELECT path FROM files WHERE root = ?").all(root) as { path: string }[]).map((r) => r.path).filter((p) => !present.has(p));
  }
  const parsed = await storeBlobs(db, root, entries);
  const up = db.prepare("INSERT OR REPLACE INTO files (root, path, sha) VALUES (?, ?, ?)");
  const del = db.prepare("DELETE FROM files WHERE root = ? AND path = ?");
  const repo = repoId(root);
  db.transaction(() => {
    for (const e of entries) up.run(root, e.path, e.sha);
    for (const p of removed) del.run(root, p);
    db.prepare("INSERT OR REPLACE INTO roots (root, repo, head, indexed_at) VALUES (?, ?, ?, ?)").run(root, repo, head, Date.now());
  })();
  return done(mode, entries.length + removed.length, parsed);
}

function gc(): { roots: number; blobs: number } {
  const db = cdb();
  let roots = 0;
  for (const { root } of db.prepare("SELECT root FROM roots").all() as { root: string }[]) {
    if (toplevel(root) === root) continue;
    db.prepare("DELETE FROM files WHERE root = ?").run(root);
    db.prepare("DELETE FROM roots WHERE root = ?").run(root);
    roots++;
  }
  const dead = (db.prepare("SELECT id FROM blobs WHERE sha NOT IN (SELECT sha FROM files)").all() as { id: number }[]).map((r) => r.id);
  db.transaction(() => {
    for (let i = 0; i < dead.length; i += 500) {
      const ids = dead.slice(i, i + 500), q = ids.map(() => "?").join(",");
      for (const t of FACT_TABLES) db.prepare(`DELETE FROM ${t} WHERE b IN (${q})`).run(...ids);
      db.prepare(`DELETE FROM blobs WHERE id IN (${q})`).run(...ids);
    }
  })();
  return { roots, blobs: dead.length };
}

// ---------- models (optional: Ollama-compatible embeddings and summaries) ----------

let probe: { at: number; models: string[] | null } | null = null;
async function models(): Promise<string[] | null> {
  if (probe && Date.now() - probe.at < 30_000) return probe.models;
  let m: string[] | null = null;
  try {
    const r = await fetch(`${EMBED_URL()}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) m = ((await r.json()) as { models: { name: string }[] }).models.map((x) => x.name);
  } catch {}
  probe = { at: Date.now(), models: m };
  return m;
}
const hasModel = (list: string[] | null, m: string) => !!m && !!list?.some((x) => x === m || x === `${m}:latest`);
const embeddingsUp = async () => process.env.OPS_EMBED !== "0" && hasModel(await models(), EMB_MODEL());

async function embed(texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 32) {
    const r = await fetch(`${EMBED_URL()}/api/embed`, {
      method: "POST",
      body: JSON.stringify({ model: EMB_MODEL(), input: texts.slice(i, i + 32), truncate: true }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!r.ok) throw new Error(`embed ${r.status}`);
    out.push(...((await r.json()) as { embeddings: number[][] }).embeddings);
  }
  return out;
}
function chunkText(path: string, src: string): { line: number; text: string }[] {
  const lines = src.split("\n");
  const out: { line: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i += CHUNK - OVERLAP) {
    const body = lines.slice(i, i + CHUNK).join("\n");
    if (body.trim()) out.push({ line: i + 1, text: `${path}\n${body}`.slice(0, 6000) });
    if (i + CHUNK >= lines.length) break;
  }
  return out;
}
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

async function embedPending(root: string, limit = 20_000): Promise<number> {
  if (!(await embeddingsUp())) return 0;
  const db = cdb(), model = EMB_MODEL();
  const todo = db.prepare("SELECT b.id, f.sha, MIN(f.path) path FROM files f JOIN blobs b ON b.sha = f.sha WHERE f.root = ? AND b.error IS NULL AND (b.emb_model IS NULL OR b.emb_model != ?) GROUP BY b.id")
    .all(root, model) as { id: number; sha: string; path: string }[];
  let n = 0;
  for (let i = 0; i < todo.length && n < limit; i += 16) {
    const part = todo.slice(i, i + 16);
    const srcs = readBlobs(root, part.map((p) => p.sha));
    for (const p of part) {
      const cs = chunkText(p.path, srcs.get(p.sha) ?? "");
      const vs = cs.length ? await embed(cs.map((c) => c.text)) : [];
      db.transaction(() => {
        db.prepare("DELETE FROM chunks WHERE b = ?").run(p.id);
        cs.forEach((c, j) => db.prepare("INSERT INTO chunks VALUES (?, ?, ?)").run(p.id, c.line, new Uint8Array(Float32Array.from(vs[j]!).buffer)));
        db.prepare("UPDATE blobs SET emb_model = ? WHERE id = ?").run(model, p.id);
      })();
      n += cs.length;
    }
  }
  return n;
}

async function summarizePending(root: string, limit = 500): Promise<number> {
  const model = SUM_MODEL();
  if (!model || !hasModel(await models(), model)) return 0;
  const db = cdb();
  const rows = db.prepare("SELECT b.id, f.sha, MIN(f.path) path FROM files f JOIN blobs b ON b.sha = f.sha WHERE f.root = ? AND b.lang IN ('ts','tsx') AND (b.sum_model IS NULL OR b.sum_model != ?) GROUP BY b.id LIMIT ?")
    .all(root, model, limit) as { id: number; sha: string; path: string }[];
  let n = 0;
  for (let i = 0; i < rows.length; i += 32) {
    const part = rows.slice(i, i + 32);
    const srcs = readBlobs(root, part.map((p) => p.sha));
    for (const p of part) {
      const src = srcs.get(p.sha);
      if (!src) continue;
      const exps = (db.prepare("SELECT name FROM exports WHERE b = ? LIMIT 40").all(p.id) as { name: string }[]).map((e) => e.name).join(", ");
      try {
        const r = await fetch(`${EMBED_URL()}/api/chat`, {
          method: "POST",
          body: JSON.stringify({
            model, stream: false, think: false, keep_alive: "2m", options: { temperature: 0, num_ctx: 8192 },
            format: { type: "object", properties: { line: { type: "string" }, paragraph: { type: "string" } }, required: ["line", "paragraph"] },
            messages: [
              { role: "system", content: "You summarize one source file for a code index. Reply as JSON: line = one sentence (<=120 chars) on what the file is for; paragraph = 2-4 sentences on its main exports and how they are used. No speculation beyond the code." },
              { role: "user", content: `path: ${p.path}\nexports: ${exps || "(none)"}\n---\n${src.split("\n").slice(0, 160).join("\n").slice(0, 12_000)}` },
            ],
          }),
        });
        if (!r.ok) continue;
        const o = JSON.parse(((await r.json()) as any).message.content) as { line: string; paragraph: string };
        db.prepare("UPDATE blobs SET sum_line = ?, sum_para = ?, sum_model = ? WHERE id = ?")
          .run(String(o.line).replace(/\s+/g, " ").slice(0, 160), String(o.paragraph).replace(/\s+/g, " ").slice(0, 800), model, p.id);
        n++;
      } catch {}
    }
  }
  return n;
}

// ---------- queries ----------

type Scope = "worktree" | "repo" | "all";
type Ctx = { db: Database; root: string | null; roots: string[]; scope: Scope };
type Hit = { root: string; path: string; sha: string };

async function context(cwd: string, scope: Scope = "worktree"): Promise<Ctx> {
  const db = cdb();
  const root = toplevel(cwd);
  if (root) await indexRoot(root, { changed: true });
  let roots: string[];
  if (scope === "worktree" && root) roots = [root];
  else if (scope === "repo" && root) roots = (db.prepare("SELECT root FROM roots WHERE repo = ?").all(repoId(root)) as { root: string }[]).map((r) => r.root);
  else roots = (db.prepare("SELECT root FROM roots").all() as { root: string }[]).map((r) => r.root);
  return { db, root, roots, scope: root ? scope : "all" };
}

const inList = (n: number) => Array(n).fill("?").join(",");
function cap(lines: string[], max = MAX_OUT): string {
  let out = "", i = 0;
  for (; i < lines.length; i++) {
    if (out.length + lines[i]!.length + 1 > max) break;
    out += lines[i] + "\n";
  }
  if (i < lines.length) out += `… ${lines.length - i} more lines cut (narrow the query or lower n)\n`;
  return out.trimEnd();
}
function blurb(db: Database, sha: string): string {
  const b = db.prepare("SELECT sum_line, header FROM blobs WHERE sha = ?").get(sha) as { sum_line: string | null; header: string } | null;
  const s = b?.sum_line || b?.header || "";
  return s.length > 110 ? s.slice(0, 107) + "…" : s;
}
const show = (ctx: Ctx, root: string, path: string) => (ctx.root === root || ctx.roots.length === 1 ? path : `${root.split("/").pop()}:${path}`);
function dedupe<T extends Hit>(ctx: Ctx, rows: T[], key: (r: T) => string): { row: T; n: number }[] {
  const m = new Map<string, { row: T; n: number }>();
  for (const r of rows) {
    const k = `${r.path}\u0000${r.sha}\u0000${key(r)}`;
    const e = m.get(k);
    if (!e) m.set(k, { row: r, n: 1 });
    else { e.n++; if (r.root === ctx.root) e.row = r; }
  }
  return [...m.values()];
}
const times = (ctx: Ctx, n: number) => (ctx.roots.length > 1 && n > 1 ? ` ×${n} worktrees` : "");

function findSymbol(ctx: Ctx, name: string, kind?: string, n = 20): string {
  const { db, roots } = ctx;
  if (!roots.length) return "no indexed worktree in scope";
  const q = (cmp: string) => db.prepare(
    `SELECT f.root, f.path, f.sha, d.name, d.kind, d.line, d.end_line, d.exported, d.container FROM defs d JOIN blobs bl ON bl.id = d.b JOIN files f ON f.sha = bl.sha
     WHERE ${cmp} AND f.root IN (${inList(roots.length)}) ${kind ? "AND d.kind = ?" : ""} LIMIT 2000`,
  ).all(name, ...roots, ...(kind ? [kind] : [])) as (Hit & { name: string; kind: string; line: number; end_line: number; exported: number; container: string })[];
  let rows = q("d.name = ?");
  let note = "";
  if (!rows.length) {
    rows = q("d.name LIKE '%' || ? || '%'");
    if (rows.length) note = `(no exact match for "${name}"; substring matches)`;
  }
  if (!rows.length) return `no definition of "${name}"${kind ? ` (kind ${kind})` : ""} in ${ctx.scope} scope (index covers committed .ts/.js/.md; try grep)`;
  const hits = dedupe(ctx, rows, (r) => `${r.name}:${r.line}`)
    .sort((a, b) => b.row.exported - a.row.exported || a.row.path.localeCompare(b.row.path) || a.row.line - b.row.line)
    .slice(0, Math.min(n, 100));
  const lines = note ? [note] : [];
  const refQ = db.prepare(`SELECT COUNT(DISTINCT f.path) c FROM refs x JOIN blobs bl ON bl.id = x.b JOIN files f ON f.sha = bl.sha WHERE x.name = ? AND f.root = ?`);
  for (const { row: r, n: k } of hits) {
    const refs = refQ.get(r.name, r.root) as { c: number };
    lines.push(`${show(ctx, r.root, r.path)}:${r.line}-${r.end_line}  ${r.kind} ${r.container ? r.container + "." : ""}${r.name}${r.exported ? " (exported)" : ""}  refs in ${refs.c} files${times(ctx, k)} — ${blurb(db, r.sha)}`);
  }
  return cap(lines);
}

function whoCalls(ctx: Ctx, symbol: string, n = 40): string {
  const { db, roots } = ctx;
  if (!roots.length) return "no indexed worktree in scope";
  const parts = symbol.split(".");
  const callee = parts.pop()!;
  const owner = parts.pop();
  const rows = db.prepare(
    `SELECT f.root, f.path, f.sha, c.full, c.line, c.caller FROM calls c JOIN blobs bl ON bl.id = c.b JOIN files f ON f.sha = bl.sha
     WHERE c.callee = ? AND f.root IN (${inList(roots.length)}) LIMIT 5000`,
  ).all(callee, ...roots) as (Hit & { full: string; line: number; caller: string })[];
  const filtered = owner ? rows.filter((r) => r.full === callee || r.full.endsWith(`.${callee}`)) : rows;
  const defs = db.prepare(`SELECT DISTINCT f.path, d.line, d.container FROM defs d JOIN blobs bl ON bl.id = d.b JOIN files f ON f.sha = bl.sha WHERE d.name = ? AND f.root = ? LIMIT 5`)
    .all(callee, ctx.root ?? roots[0]!) as { path: string; line: number; container: string }[];
  const head = defs.length
    ? `defined: ${defs.map((d) => `${d.path}:${d.line}${d.container ? ` (${d.container})` : ""}`).join(", ")}`
    : `no definition of "${callee}" in this worktree (external or dynamic)`;
  if (!filtered.length) return `${head}\nno call sites in ${ctx.scope} scope`;
  const byFile = new Map<string, { r: Hit; sites: string[]; n: number }>();
  for (const { row: r, n: k } of dedupe(ctx, filtered, (x) => `${x.line}`)) {
    const key = `${r.path}\u0000${r.sha}`;
    const e = byFile.get(key) ?? { r, sites: [], n: k };
    e.sites.push(`${r.caller}@${r.line}${r.full !== callee ? ` ${r.full}()` : ""}`);
    byFile.set(key, e);
  }
  const files = [...byFile.values()].sort((a, b) => a.r.path.localeCompare(b.r.path));
  const lines = [head, `${filtered.length} call sites in ${files.length} files (${ctx.scope} scope; name match, no types)`];
  const impQ = db.prepare("SELECT source FROM imports WHERE b = (SELECT id FROM blobs WHERE sha = ?) AND alias = ? LIMIT 1");
  const locQ = db.prepare("SELECT 1 FROM defs WHERE b = (SELECT id FROM blobs WHERE sha = ?) AND name = ? LIMIT 1");
  let shown = 0;
  for (const f of files) {
    if (shown >= n) break;
    const imp = impQ.get(f.r.sha, callee) as { source: string } | null;
    const how = imp ? ` [import ${imp.source}]` : locQ.get(f.r.sha, callee) ? " [local def]" : "";
    const sites = f.sites.slice(0, 8).join(", ") + (f.sites.length > 8 ? `, +${f.sites.length - 8}` : "");
    lines.push(`${show(ctx, f.r.root, f.r.path)}${how}${times(ctx, f.n)}: ${sites}`);
    shown += f.sites.length;
  }
  return cap(lines);
}

function resolveSpec(fromPath: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  return normalize(join(dirname(fromPath), spec)).replace(/\\/g, "/").replace(/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/, "");
}
function toRel(ctx: Ctx, path: string): string {
  let p = path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (isAbsolute(p) && ctx.root) p = relative(ctx.root, normRoot(p)).replace(/\\/g, "/");
  return p.replace(/^\.\//, "");
}

function explainModule(ctx: Ctx, path: string): string {
  const { db } = ctx;
  const root = ctx.root ?? ctx.roots[0];
  if (!root) return "no indexed worktree";
  const rel = toRel(ctx, path);
  const file = db.prepare("SELECT path, sha FROM files WHERE root = ? AND path = ?").get(root, rel) as { path: string; sha: string } | null;
  if (!file) {
    const rows = (rel && rel !== "."
      ? db.prepare("SELECT path, sha FROM files WHERE root = ? AND path LIKE ? || '/%' ORDER BY path").all(root, rel)
      : db.prepare("SELECT path, sha FROM files WHERE root = ? ORDER BY path").all(root)) as { path: string; sha: string }[];
    if (!rows.length) return `"${rel}" is not an indexed file or directory (indexed: committed .ts/.js/.md at HEAD; use files or grep for others)`;
    const lines = [`${rel || "."}/ — ${rows.length} indexed files`];
    const lq = db.prepare("SELECT lines FROM blobs WHERE sha = ?");
    for (const r of rows.slice(0, 80)) lines.push(`${r.path}:1-${(lq.get(r.sha) as any)?.lines ?? "?"} — ${blurb(db, r.sha)}`);
    if (rows.length > 80) lines.push(`… ${rows.length - 80} more files`);
    return cap(lines);
  }
  const b = db.prepare("SELECT * FROM blobs WHERE sha = ?").get(file.sha) as { lang: string; lines: number; header: string; sum_line: string | null; sum_para: string | null; sum_model: string | null };
  const lines = [`${file.path}:1-${b.lines} (${b.lang ?? "?"}, blob ${file.sha.slice(0, 8)})`];
  lines.push(`summary: ${b.sum_line || b.header || "(none: no header comment)"}${b.sum_model ? ` [${b.sum_model}]` : b.header ? " [header comment]" : ""}`);
  if (b.sum_para) lines.push(b.sum_para);
  const bid = "(SELECT id FROM blobs WHERE sha = ?)";
  const exps = db.prepare(`SELECT name, line FROM exports WHERE b = ${bid} ORDER BY line`).all(file.sha) as { name: string; line: number }[];
  if (exps.length) lines.push(`exports (${exps.length}): ${exps.slice(0, 40).map((e) => `${e.name}:${e.line}`).join(", ")}${exps.length > 40 ? " …" : ""}`);
  const defs = db.prepare(`SELECT name, kind, line, end_line, container FROM defs WHERE b = ${bid} AND (container = '' OR kind = 'method') ORDER BY line`)
    .all(file.sha) as { name: string; kind: string; line: number; end_line: number; container: string }[];
  if (defs.length) {
    lines.push(`top-level defs (${defs.length}):`);
    for (const d of defs.slice(0, 50)) lines.push(`  ${d.line}-${d.end_line} ${d.kind} ${d.container ? d.container + "." : ""}${d.name}`);
    if (defs.length > 50) lines.push(`  … ${defs.length - 50} more`);
  }
  const imps = db.prepare(`SELECT DISTINCT source FROM imports WHERE b = ${bid} AND source != ''`).all(file.sha) as { source: string }[];
  if (imps.length) lines.push(`imports: ${imps.map((i) => i.source).slice(0, 30).join(", ")}`);
  const stem = file.path.replace(/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/, "");
  const base = stem.split("/").pop()!.replace(/^index$/, "");
  const cands = db.prepare(`SELECT DISTINCT f.path, i.source FROM imports i JOIN blobs bl ON bl.id = i.b JOIN files f ON f.sha = bl.sha WHERE f.root = ? AND i.source LIKE '%' || ? || '%'`)
    .all(root, base || stem.split("/").slice(-2, -1)[0] || stem) as { path: string; source: string }[];
  const users = [...new Set(cands.filter((c) => { const r = resolveSpec(c.path, c.source); return r === stem || r === stem.replace(/\/index$/, ""); }).map((c) => c.path))];
  if (users.length) lines.push(`imported by (${users.length}): ${users.slice(0, 25).join(", ")}${users.length > 25 ? " …" : ""}`);
  return cap(lines);
}

async function searchConcept(ctx: Ctx, query: string, n = 10): Promise<string> {
  const { db, roots } = ctx;
  if (!roots.length) return "no indexed worktree in scope";
  const up = await embeddingsUp();
  const vecs = up
    ? (db.prepare(`SELECT f.root, f.path, f.sha, c.line, c.vec FROM chunks c JOIN blobs bl ON bl.id = c.b JOIN files f ON f.sha = bl.sha WHERE f.root IN (${inList(roots.length)}) AND bl.emb_model = ?`)
        .all(...roots, EMB_MODEL()) as (Hit & { line: number; vec: Uint8Array })[])
    : null;
  if (!vecs?.length) {
    const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "how", "what", "where", "when", "does", "are"]);
    const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 2 && !STOP.has(w));
    const why = up ? `no vectors yet (ops code index --embed)` : `no ${EMB_MODEL()} at ${EMBED_URL()} (optional)`;
    if (!words.length) return `embeddings unavailable: ${why}`;
    const rows = db.prepare(`SELECT f.root, f.path, f.sha, b.header, b.sum_line FROM files f JOIN blobs b ON b.sha = f.sha WHERE f.root = ?`)
      .all(ctx.root ?? roots[0]!) as (Hit & { header: string; sum_line: string | null })[];
    const defQ = db.prepare("SELECT group_concat(name, ' ') n FROM defs WHERE b = (SELECT id FROM blobs WHERE sha = ?) AND container = ''");
    const scored = rows.map((r) => {
      const hay = `${r.path} ${r.header} ${r.sum_line ?? ""} ${(defQ.get(r.sha) as any)?.n ?? ""}`.toLowerCase();
      return { r, s: words.filter((w) => hay.includes(w)).length };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, n);
    return cap([`embeddings unavailable: ${why}. Lexical match on path, header and exported names:`, ...scored.map((x) => `${x.r.path}:1 (${x.s}/${words.length} words) — ${blurb(db, x.r.sha)}`)]);
  }
  const [qv] = await embed([`${QUERY_PREFIX}${query}`]);
  const best = new Map<string, { h: Hit & { line: number }; s: number }>();
  for (const c of vecs) {
    const v = new Float32Array(c.vec.buffer, c.vec.byteOffset, c.vec.byteLength / 4);
    const s = cosine(qv!, v);
    const k = `${c.path}\u0000${c.sha}`;
    const e = best.get(k);
    if (!e || e.s < s) best.set(k, { h: c, s });
  }
  const top = [...best.values()].sort((a, b) => b.s - a.s).slice(0, Math.min(n, 50));
  return cap(top.map((t) => `${t.s.toFixed(3)}  ${show(ctx, t.h.root, t.h.path)}:${t.h.line}-${t.h.line + CHUNK - 1} — ${blurb(db, t.h.sha)}`));
}

function recentChanges(cwd: string, path: string, n = 10): string {
  const root = toplevel(cwd);
  if (!root) return "changes needs a folder inside a git worktree";
  let rel = path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (isAbsolute(rel)) rel = relative(root, normRoot(rel)).replace(/\\/g, "/");
  rel = rel.replace(/^\.\//, "") || ".";
  const r = git(root, ["log", `-n${Math.min(n, 50)}`, "--no-color", "--no-renames", "--format=%x1e%h%x1f%ad%x1f%an%x1f%s", "--date=short", "-U0", "-p", "--", rel]);
  if (!r.ok) return `git log failed: ${r.err.trim()}`;
  const lines: string[] = [];
  for (const rec of r.out.split("\x1e").slice(1)) {
    const [meta, ...body] = rec.split("\n");
    const [h, date, author, subject] = meta!.split("\x1f");
    lines.push(`${h} ${date} ${author}: ${subject}`);
    const files = new Map<string, { ranges: string[]; add: number; del: number }>();
    let cur: { ranges: string[]; add: number; del: number } | null = null;
    let old = "", header = false;
    for (const l of body) {
      if (l.startsWith("diff --git ")) { header = true; cur = null; }
      else if (header && l.startsWith("--- ")) old = l.slice(4).replace(/^a\//, "");
      else if (header && l.startsWith("+++ ")) {
        const p = l.slice(4).replace(/^b\//, "");
        files.set(p === "/dev/null" ? `${old} (deleted)` : p, (cur = { ranges: [], add: 0, del: 0 }));
      } else if (l.startsWith("@@")) {
        header = false;
        const m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (m && cur) {
          const start = Number(m[3]), len = m[4] === undefined ? 1 : Number(m[4]);
          cur.ranges.push(len === 0 ? `${start}(del)` : len === 1 ? `${start}` : `${start}-${start + len - 1}`);
        }
      } else if (cur && !header && l.startsWith("+")) cur.add++;
      else if (cur && !header && l.startsWith("-")) cur.del++;
    }
    let k = 0;
    for (const [p, f] of files) {
      if (k++ >= 12) { lines.push(`  … ${files.size - 12} more files`); break; }
      lines.push(`  ${p}: ${f.ranges.slice(0, 8).join(", ")}${f.ranges.length > 8 ? ` +${f.ranges.length - 8} hunks` : ""} (+${f.add}/-${f.del})`);
    }
  }
  return lines.length ? cap(lines) : `no commits touch "${rel}"`;
}

// ---------- grep and files: compact, .gitignore-aware ----------

// ripgrep: on PATH, else the copy inside the Claude Code binary (it runs as rg when ARGV0=rg), else git grep.
type Rg = { bin: string; env?: Record<string, string | undefined> };
let rgCache: Rg | null | undefined;
function RG(): Rg | null {
  if (rgCache !== undefined) return rgCache;
  rgCache = null;
  if (process.env.OPS_NO_RG === "1") return null;
  const own = Bun.which("rg");
  if (own) return (rgCache = { bin: own });
  const claude = Bun.which("claude");
  if (claude) {
    const env = { ...process.env, ARGV0: "rg" };
    try {
      const r = Bun.spawnSync([claude, "--version"], { env, windowsHide: true, stdin: "ignore" });
      if (r.exitCode === 0 && r.stdout.toString().startsWith("ripgrep")) rgCache = { bin: claude, env };
    } catch {}
  }
  return rgCache;
}

export function grep(cwd: string, o: { pattern: string; path?: string; glob?: string; literal?: boolean; ignoreCase?: boolean; context?: number; n?: number }): string {
  const ctxN = Math.max(0, Math.min(Number(o.context ?? 0), 5));
  const maxMatches = Math.max(1, Math.min(Number(o.n ?? 100), 500));
  const target = o.path || ".";
  let cmd: string[];
  const rg = RG();
  if (rg) {
    cmd = [rg.bin, "-n", "--no-heading", "--null", "--color=never", "--max-columns=300", "--max-columns-preview", "--max-count=50",
      ...(o.literal ? ["-F"] : []), ...(o.ignoreCase ? ["-i"] : ["-S"]), ...(o.glob ? ["-g", o.glob] : []), ...(ctxN ? ["-C", String(ctxN)] : []),
      "-e", o.pattern, "--", target];
  } else {
    if (!toplevel(cwd)) fail("grep needs ripgrep (rg) on PATH, or a git repository");
    cmd = ["git", "-c", "core.quotepath=off", "grep", "-n", "-z", "-I", "--untracked", "--no-color", "-E", ...(o.literal ? ["-F"] : []), ...(o.ignoreCase ? ["-i"] : []),
      ...(ctxN ? ["-C", String(ctxN)] : []), "-e", o.pattern, "--", o.glob ? `${target === "." ? "" : target.replace(/\/$/, "") + "/"}${o.glob}` : target];
  }
  const r = Bun.spawnSync(cmd, { cwd, env: rg?.env, windowsHide: true, stdin: "ignore" });
  const out = r.stdout.toString();
  if (r.exitCode === 1 && !out) return `no matches for ${JSON.stringify(o.pattern)} in ${target}`;
  if (r.exitCode !== 0 && r.exitCode !== 1) return `grep failed: ${r.stderr.toString().trim().slice(0, 300)}`;
  const byFile = new Map<string, string[]>();
  let total = 0;
  for (const raw of out.split("\n")) {
    if (!raw || raw === "--") continue;
    const z = raw.indexOf("\0");
    if (z < 0) continue;
    const file = raw.slice(0, z).replace(/\\/g, "/").replace(/^\.\//, "");
    const m = raw.slice(z + 1).match(/^(\d+)([\0:\-=])(.*)$/s);
    if (!m) continue;
    const isMatch = m[2] === ":" || m[2] === "\0";
    if (isMatch) total++;
    const text = m[3]!.replace(/\0/g, "").trim();
    const arr = byFile.get(file) ?? byFile.set(file, []).get(file)!;
    arr.push(`  ${m[1]}${isMatch ? ":" : "-"} ${text.length > 200 ? text.slice(0, 197) + "…" : text}`);
  }
  const files = [...byFile.keys()];
  const lines = [`${total} matches in ${files.length} files${rg ? "" : " (git grep)"}`];
  let shown = 0;
  const perFile = ctxN ? 6 * (1 + 2 * ctxN) : 8;
  for (const f of files) {
    if (shown >= maxMatches) { lines.push(`… ${files.length - files.indexOf(f)} more files (narrow path/glob or raise n)`); break; }
    const ls = byFile.get(f)!;
    lines.push(f);
    lines.push(...ls.slice(0, perFile));
    if (ls.length > perFile) lines.push(`  … +${ls.length - perFile} lines in this file`);
    shown += Math.min(ls.length, perFile);
  }
  return cap(lines);
}

export function files(cwd: string, o: { glob?: string; path?: string; n?: number }): string {
  const target = o.path || ".";
  const rg = RG();
  let list: string[];
  if (rg) {
    const r = Bun.spawnSync([rg.bin, "--files", "--color=never", ...(o.glob ? ["-g", o.glob] : []), "--", target], { cwd, env: rg.env, windowsHide: true, stdin: "ignore" });
    list = r.stdout.toString().split("\n");
  } else {
    if (!toplevel(cwd)) fail("files needs ripgrep (rg) on PATH, or a git repository");
    const r = Bun.spawnSync(["git", "-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard", "--", target], { cwd, windowsHide: true, stdin: "ignore" });
    list = r.stdout.toString().split("\n");
    if (o.glob) { const g = new Bun.Glob(o.glob.includes("/") ? o.glob : `**/${o.glob}`); list = list.filter((p) => g.match(p)); }
  }
  list = list.map((p) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean).sort();
  if (!list.length) return `no files${o.glob ? ` matching ${o.glob}` : ""} in ${target}`;
  const max = Math.max(1, Math.min(Number(o.n ?? 400), 3000));
  const byDir = new Map<string, string[]>();
  for (const p of list.slice(0, max)) {
    const i = p.lastIndexOf("/");
    const d = i < 0 ? "." : p.slice(0, i);
    (byDir.get(d) ?? byDir.set(d, []).get(d)!).push(i < 0 ? p : p.slice(i + 1));
  }
  const lines = [`${list.length} files${list.length > max ? ` (first ${max})` : ""}`];
  for (const [d, fs] of byDir) lines.push(`${d}/ (${fs.length}): ${fs.join(", ")}`);
  return cap(lines);
}

// ---------- git hooks: reindex in the background after commit, merge, rewrite, branch switch ----------

const HOOKS = ["post-commit", "post-merge", "post-rewrite", "post-checkout"] as const;
const MARK = "# ops code hook";
const PRE = ".pre-ops";

function hookScript(hook: string, self: string[]): string {
  const q = (s: string) => `"${s.replace(/\\/g, "/")}"`;
  return `#!/bin/sh
${MARK}: keeps the ops code index current (ops code hooks uninstall restores ${hook}${PRE})
hookdir=$(dirname "$0")
rc=0
if [ -x "$hookdir/${hook}${PRE}" ]; then "$hookdir/${hook}${PRE}" "$@"; rc=$?; fi
${hook === "post-checkout" ? '[ "$3" = "1" ] || exit $rc\n' : ""}if [ "\${OPS_CODE_HOOK:-1}" != "0" ] && [ -f ${q(self[0]!)} ]; then
  root=$(git rev-parse --show-toplevel 2>/dev/null)
  (${self.map(q).join(" ")} code index --changed --quiet --root "$root" </dev/null >/dev/null 2>&1 &)
fi
exit $rc
`;
}
function hooksDir(dir: string): { path: string; tracked: boolean } {
  const top = toplevel(dir) ?? fail(`not a git repo: ${dir}`);
  let p = git(top, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]).out.trim();
  if (!isAbsolute(p)) p = resolve(top, p);
  const custom = git(top, ["config", "--get", "core.hooksPath"]).out.trim();
  return { path: p.replace(/\\/g, "/"), tracked: !!custom && git(top, ["ls-files", "--error-unmatch", "--", custom]).ok };
}
function hooksStatus(dir: string): string[] {
  const { path, tracked } = hooksDir(dir);
  return [`hooks ${path}${tracked ? " (tracked core.hooksPath: not managed)" : ""}`, ...HOOKS.map((h) => {
    const f = join(path, h);
    if (!existsSync(f)) return `  ${h}: missing`;
    if (!readFileSync(f, "utf8").includes(MARK)) return `  ${h}: other hook`;
    return `  ${h}: installed${existsSync(f + PRE) ? " (chained)" : ""}`;
  })];
}
function hooksInstall(dir: string, self: string[]): string[] {
  const { path, tracked } = hooksDir(dir);
  if (tracked) return [`${path} is tracked in the repo (core.hooksPath); not editing it. Add to ${HOOKS.join(", ")}:`,
    `  (${self.map((s) => `"${s.replace(/\\/g, "/")}"`).join(" ")} code index --changed --quiet --root "$(git rev-parse --show-toplevel)" </dev/null >/dev/null 2>&1 &)`];
  mkdirSync(path, { recursive: true });
  const out: string[] = [];
  for (const h of HOOKS) {
    const f = join(path, h);
    if (existsSync(f) && !readFileSync(f, "utf8").includes(MARK)) {
      if (existsSync(f + PRE)) fail(`${f}${PRE} already exists; resolve by hand`);
      renameSync(f, f + PRE);
      out.push(`${h}: chained the existing hook`);
    } else out.push(`${h}: installed`);
    writeFileSync(f, hookScript(h, self));
    try { chmodSync(f, 0o755); } catch {}
  }
  return out;
}
function hooksUninstall(dir: string): string[] {
  const { path } = hooksDir(dir);
  const out: string[] = [];
  for (const h of HOOKS) {
    const f = join(path, h);
    if (!existsSync(f) || !readFileSync(f, "utf8").includes(MARK)) continue;
    unlinkSync(f);
    if (existsSync(f + PRE)) { renameSync(f + PRE, f); out.push(`${h}: restored the previous hook`); }
    else out.push(`${h}: removed`);
  }
  return out.length ? out : ["no ops hooks installed"];
}

// ---------- CLI ----------

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function has(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}
function logUsage(tool: string, bytes: number, ms: number) {
  try { appendFileSync(join(HOME, "code-usage.jsonl"), JSON.stringify({ at: new Date().toISOString(), tool, bytes, ms }) + "\n"); } catch {}
}

/** Index with a per-root lock; repeat while HEAD keeps moving (rebases fire many hooks). */
async function indexLocked(root: string, changed: boolean, embedToo: boolean, quiet: boolean): Promise<string[]> {
  const top = toplevel(root) ?? fail(`not a git worktree: ${root}`);
  const lock = join(HOME, "code-locks", createHash("sha1").update(top).digest("hex").slice(0, 16) + ".lock");
  mkdirSync(dirname(lock), { recursive: true });
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs < 15 * 60_000) return quiet ? [] : [`${top}: another index run holds the lock`];
    writeFileSync(lock, String(process.pid));
  } catch { return []; }
  const out: string[] = [];
  try {
    for (let pass = 0; pass < 5; pass++) {
      const s = await indexRoot(top, { changed });
      out.push(`${s.root}: ${s.mode}, ${s.paths} paths, ${s.parsed} new blobs, ${s.ms} ms`);
      if (embedToo) {
        const e = await embedPending(top);
        if (e) out.push(`  embedded ${e} chunks`);
        const m = await summarizePending(top);
        if (m) out.push(`  summarized ${m} files`);
      }
      if (git(top, ["rev-parse", "HEAD"]).out.trim() === s.head) break;
      changed = true;
    }
  } finally { try { unlinkSync(lock); } catch {} }
  return out;
}

const CODE_HELP = `ops code: index and search code (TS/JS symbols; .md headings; grep anything)
  ops code find <name> [--kind function|class|method|interface|type|enum|const] [--scope worktree|repo|all] [-n N]
  ops code calls <name|Owner.method> [--scope ...] [-n N]      who calls it, grouped by file
  ops code explain <file|dir>                                    summary, exports, defs, imports, imported-by
  ops code search "<concept>" [--scope ...] [-n N]               embeddings if available, else lexical
  ops code changes <file|dir> [-n N]                             recent commits with changed line ranges
  ops code grep <pattern> [path] [--glob G] [-F] [-i] [-C N] [-n N]   ripgrep, grouped per file, capped
  ops code files [glob] [--in path] [-n N]                       file list grouped by folder, .gitignore respected
  ops code index [--changed] [--embed] [--root DIR] [--quiet]    (queries reindex on their own)
  ops code hooks install|uninstall|status                        reindex after commit/merge/checkout
  ops code status | gc
all queries take --root DIR (default: the current folder)`;

export async function cmdCode(args: string[], env: CodeEnv) {
  HOME = env.home;
  args = [...args];
  const sub = args.shift();
  const cwd = resolve(opt(args, "--root") ?? process.cwd());
  const scope = (opt(args, "--scope") ?? "worktree") as Scope;
  if (!["worktree", "repo", "all"].includes(scope)) fail("--scope worktree|repo|all");
  const nArg = opt(args, "-n");
  const n = nArg ? Number(nArg) : undefined;
  const t0 = performance.now();
  let text: string;
  switch (sub) {
    case "find": {
      const kind = opt(args, "--kind");
      const name = args[0] ?? fail("usage: ops code find <name>");
      text = findSymbol(await context(cwd, scope), name, kind, n);
      break;
    }
    case "calls": text = whoCalls(await context(cwd, scope), args[0] ?? fail("usage: ops code calls <name>"), n); break;
    case "explain": text = explainModule(await context(cwd, "worktree"), args[0] ?? "."); break;
    case "search": text = await searchConcept(await context(cwd, scope), args.join(" ") || fail("usage: ops code search <query>"), n); break;
    case "changes": text = recentChanges(cwd, args[0] ?? ".", n); break;
    case "grep": {
      const glob = opt(args, "--glob"), C = opt(args, "-C");
      const literal = has(args, "-F"), ignoreCase = has(args, "-i");
      text = grep(cwd, { pattern: args[0] ?? fail("usage: ops code grep <pattern> [path]"), path: args[1], glob, literal, ignoreCase, context: C ? Number(C) : 0, n });
      break;
    }
    case "files": { const p = opt(args, "--in"); text = files(cwd, { glob: args[0], path: p, n }); break; }
    case "index": {
      const quiet = has(args, "--quiet");
      if (quiet) try { setPriority(19); } catch {}
      const lines = await indexLocked(cwd, has(args, "--changed"), has(args, "--embed") || quiet, quiet);
      if (!quiet) console.log(lines.join("\n") || "nothing to do");
      return;
    }
    case "hooks": {
      const a = args[0] ?? "status";
      const lines = a === "install" ? hooksInstall(cwd, env.self) : a === "uninstall" ? hooksUninstall(cwd) : hooksStatus(cwd);
      console.log(lines.join("\n"));
      return;
    }
    case "gc": { const g = gc(); console.log(`dropped ${g.roots} gone worktrees, ${g.blobs} unused blobs`); return; }
    case "status": {
      const db = cdb();
      const roots = db.prepare("SELECT root, head, indexed_at FROM roots ORDER BY indexed_at DESC").all() as any[];
      const c = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as any).n;
      const lines = [`${roots.length} worktrees, ${c("blobs")} blobs, ${c("defs")} defs, ${c("calls")} calls, ${c("chunks")} vectors`];
      for (const r of roots.slice(0, 20)) lines.push(`  ${r.root} @ ${String(r.head).slice(0, 8)} (${new Date(r.indexed_at).toISOString().slice(0, 16).replace("T", " ")})`);
      const rg = RG();
      lines.push(`ripgrep: ${rg ? (rg.env ? "the copy inside Claude Code" : rg.bin) : "none (grep falls back to git grep)"}`);
      lines.push(`embeddings: ${(await embeddingsUp()) ? `${EMB_MODEL()} at ${EMBED_URL()}` : "off (optional: an Ollama-compatible server with " + EMB_MODEL() + ")"}`);
      if (SUM_MODEL()) lines.push(`summaries: ${SUM_MODEL()}`);
      try {
        const u = readFileSync(join(HOME, "code-usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const bytes = u.reduce((a, x) => a + x.bytes, 0);
        lines.push(`queries: ${u.length}, ${Math.round(bytes / 1024)} KB returned (avg ${Math.round(bytes / Math.max(u.length, 1))} bytes)`);
      } catch {}
      if (toplevel(cwd)) lines.push(...hooksStatus(cwd));
      console.log(lines.join("\n"));
      return;
    }
    case undefined: case "help": case "-h": case "--help": console.log(CODE_HELP); return;
    default: fail(`unknown: ops code ${sub}; try ops code help`);
  }
  logUsage(sub!, text.length, Math.round(performance.now() - t0));
  console.log(text);
}
