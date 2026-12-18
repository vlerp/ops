import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OPS = resolve(import.meta.dir, "..", "src", "ops.ts");
const dir = mkdtempSync(join(tmpdir(), "ops-test-"));
const env = {
  ...process.env,
  OPS_DB: join(dir, "ops.db"),
  OPS_ROOT: join(dir, "root"),
  OPS_MACHINE_FILE: join(dir, "machine.json"),
  OPS_NOTIFY: "0",
  OPS_NO_SERVE: "1",
};
delete (env as any).CLAUDECODE;
delete (env as any).OPS_TAB;
delete (env as any).TERM_PROGRAM;
delete (env as any).TMUX;

function ops(args: string[], tab?: string, stdin?: string) {
  const e: Record<string, string | undefined> = { ...env };
  if (tab) e.OPS_TAB = tab; else delete e.OPS_TAB;
  const r = Bun.spawnSync(["bun", OPS, ...args], { env: e as any, cwd: dir, stdin: stdin ? Buffer.from(stdin) : "ignore" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

test("identity falls back to the folder name", () => {
  const r = ops(["state", "set", "x"]);
  expect(r.code).toBe(0);
  const name = dir.split(/[\\/]/).pop()!.toLowerCase();
  expect(r.out).toContain(`state ${name}: x`);
});

test("state set/get", () => {
  expect(ops(["state", "set", "build", "ops", "--blocked-on", "review"], "alpha").code).toBe(0);
  expect(ops(["state", "get"], "alpha").out).toContain("alpha: build ops [blocked on review]");
  ops(["state", "set", "ship"], "alpha");
  const g = ops(["state", "get", "alpha"]).out;
  expect(g).toContain("alpha: ship");
  expect(g).not.toContain("blocked");
});

test("store is WAL", () => {
  const { Database } = require("bun:sqlite");
  const d = new Database(env.OPS_DB);
  expect(d.query("PRAGMA journal_mode").get().journal_mode).toBe("wal");
  d.close();
});

test("send/inbox returns only new rows", () => {
  expect(ops(["send", "beta", "bogus", "-"], "alpha").code).toBe(1);
  expect(ops(["send", "beta", "handoff", "docs/x.md", "please", "review"], "alpha").out).toMatch(/sent #\d+ to beta/);
  ops(["send", "beta", "note", "-", "fyi"], "alpha");
  const ctx = ops(["context"], "beta").out;
  expect(ctx).toContain("2 unread");
  const first = ops(["inbox"], "beta").out;
  expect(first).toContain("alpha handoff docs/x.md: please review");
  expect(first).toContain("alpha note: fyi");
  expect(ops(["inbox"], "beta").out).toBe("inbox empty");
  expect(ops(["inbox", "--since", "1"], "beta").out).toContain("fyi");
  expect(ops(["inbox"], "alpha").out).toBe("inbox empty");
});

test("ask/asks/answer", () => {
  expect(ops(["ask", "ship to main?"], "alpha").out).toMatch(/ask #1 open/);
  expect(ops(["asks"]).out).toContain("#1 [open] alpha: ship to main?");
  expect(ops(["answer", "1", "yes"], "alpha").code).toBe(1);
  expect(ops(["answer", "1", "yes"]).out).toBe("ask #1 closed");
  expect(ops(["asks"]).out).toBe("no open asks");
  expect(ops(["context"], "alpha").out).toContain("=> yes");
});

test("mem get/set", () => {
  expect(ops(["mem", "get", "k"]).code).toBe(1);
  ops(["mem", "set", "port.router", "5170"], "alpha");
  expect(ops(["mem", "get", "port.router"], "beta").out).toBe("5170");
  ops(["mem", "set", "long"], "alpha", "from stdin");
  expect(ops(["mem", "get", "long"]).out).toBe("from stdin");
});

test("context is bounded and shows handoff", () => {
  writeFileSync(join(dir, "HANDOFF.md"), "# h\n");
  for (let i = 0; i < 80; i++) ops(["send", "gamma", "note", "-", `m${i}`], "alpha");
  const c = ops(["context"], "gamma").out.split("\n");
  expect(c.length).toBeLessThanOrEqual(150);
  expect(c.join("\n")).toContain("handoff:");
  expect(c.join("\n")).toContain("... 20 more");
}, 60000);

test("init is idempotent and never overwrites", () => {
  const a = ops(["init", "demo"]);
  expect(a.code).toBe(0);
  const repo = join(env.OPS_ROOT, "demo");
  for (const f of ["ops.json", "CLAUDE.md", ".claude/settings.json", ".gitignore", "ops-export", ".git"])
    expect(existsSync(join(repo, f))).toBe(true);
  const cfg = JSON.parse(readFileSync(join(repo, "ops.json"), "utf8"));
  expect(cfg.game.host).toBe("demo.vlerp.dev");
  writeFileSync(join(repo, "CLAUDE.md"), "mine");
  const b = ops(["init", "demo"]);
  expect(b.out).not.toContain("created");
  expect(b.out).toContain("already registered");
  expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toBe("mine");
  expect(ops(["init", "Bad Slug"]).code).toBe(1);
});

test("machine init is idempotent", () => {
  const a = ops(["machine", "init", "--role", "laptop"]);
  expect(a.out).toContain("created");
  const m = JSON.parse(readFileSync(env.OPS_MACHINE_FILE, "utf8"));
  expect(m.role).toBe("laptop");
  expect(m.fleetId).toMatch(/-/);
  expect(ops(["machine", "init"]).out).toContain("kept");
});

test("start inits a new project, then reports", () => {
  const a = ops(["start", "fresh"], "alpha");
  expect(a.out).toContain("running init");
  expect(existsSync(join(env.OPS_ROOT, "fresh", "ops.json"))).toBe(true);
  const b = ops(["start", "fresh"], "alpha");
  expect(b.out).not.toContain("running init");
  expect(b.out).toContain("task: ship");
});

test("event and events", () => {
  expect(ops(["event", "landed", "abc123"], "alpha").out).toMatch(/event #\d+ landed/);
  expect(ops(["events"]).out).toContain("landed abc123 (alpha)");
});

test("watch wakes on a message and times out with 2", async () => {
  const e: any = { ...env, OPS_TAB: "watcher" };
  const p = Bun.spawn(["bun", OPS, "watch", "--timeout", "20"], { env: e, cwd: dir, stdout: "pipe" });
  await Bun.sleep(1200);
  ops(["send", "watcher", "note", "-", "wake up"], "alpha");
  expect(await p.exited).toBe(0);
  expect(await new Response(p.stdout).text()).toContain("wake up");
  ops(["inbox"], "watcher");
  const t = ops(["watch", "--timeout", "1"], "watcher");
  expect(t.code).toBe(2);
}, 30000);

test("up, ps, down run services from ops.json", async () => {
  const proj = join(dir, "svc");
  require("node:fs").mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "server.ts"), "Bun.serve({ port: 53917, fetch: () => new Response('ok') }); setInterval(() => {}, 1000);");
  writeFileSync(join(proj, "ops.json"), JSON.stringify({ slug: "svc", services: [{ name: "web", cmd: `bun server.ts`, port: 53917 }] }));
  const run = (a: string[]) => { const r = Bun.spawnSync(["bun", OPS, ...a], { env: env as any, cwd: proj }); return r.stdout.toString(); };
  expect(run(["up"])).toContain("web: started");
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await Bun.sleep(250); up = run(["ps"]).includes("web: up"); }
  expect(up).toBe(true);
  expect(run(["up"])).toContain("already up");
  expect(run(["down"])).toContain("web: stopped");
  await Bun.sleep(800);
  expect(run(["ps"])).toContain("web: down");
}, 30000);

test("open --dry-run writes a launcher with the session name", () => {
  const r = ops(["open", "reviewer", "--in", dir, "--dry-run", "review the diff"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("open: would run");
  expect(r.out).toContain("reviewer");
});

test("sync through a shared folder merges two machines", () => {
  const shared = join(dir, "fleet");
  const b = { ...env, OPS_DB: join(dir, "b.db"), OPS_MACHINE_FILE: join(dir, "b.json") } as any;
  const runB = (a: string[], tab?: string) => Bun.spawnSync(["bun", OPS, ...a], { env: tab ? { ...b, OPS_TAB: tab } : b, cwd: dir }).stdout.toString();
  runB(["machine", "init", "--name", "bee"]);
  runB(["send", "alpha", "handoff", "doc.md", "from b"], "remote");
  runB(["join", shared]);
  expect(ops(["join", shared]).out).toMatch(/sync: [1-9]\d* rows in/);
  expect(ops(["inbox", "--peek"], "alpha").out).toContain("from b");
  expect(runB(["sync"])).toContain("sync:");
  expect(ops(["sync"]).out).toContain("0 rows in");
}, 30000);

test("peers sync over HTTP with the fleet secret", async () => {
  const b = { ...env, OPS_DB: join(dir, "p.db"), OPS_MACHINE_FILE: join(dir, "p.json") } as any;
  const runB = (a: string[], tab?: string) => Bun.spawnSync(["bun", OPS, ...a], { env: tab ? { ...b, OPS_TAB: tab } : b, cwd: dir }).stdout.toString().trim();
  runB(["machine", "init", "--name", "peerb"]);
  const secret = runB(["peer", "secret"]);
  const srv = Bun.spawn(["bun", OPS, "serve", "--port", "53918", "--host", "127.0.0.1"], { env: b, cwd: dir, stdout: "ignore", stderr: "ignore" });
  try {
    runB(["send", "alpha", "note", "-", "over the wire"], "peerside");
    await Bun.sleep(1200);
    ops(["peer", "add", "127.0.0.1:53918"]);
    expect(ops(["sync"]).out).toContain("refused");
    ops(["peer", "secret", secret]);
    ops(["send", "peerside", "note", "-", "back at you"], "alpha");
    expect(ops(["sync"]).out).toMatch(/peerb: [1-9]\d* rows in/);
    expect(ops(["inbox", "--peek"], "alpha").out).toContain("over the wire");
    expect(runB(["inbox", "--peek"], "peerside")).toContain("back at you");
    // Incremental: nothing changed, nothing moves; a read on one machine is a read on the other.
    expect(ops(["sync"]).out).toContain("peerb: 0 rows in, 0 rows taken");
    runB(["inbox"], "peerside");
    await Bun.sleep(300);
    expect(ops(["sync"]).out).toMatch(/peerb: [1-9]\d* rows in/);
    expect(ops(["inbox", "--peek"], "peerside").out).toBe("inbox empty");
    ops(["peer", "rm", "127.0.0.1:53918"]);
  } finally { srv.kill(); }
}, 30000);

test("mcp server speaks JSON-RPC and names sessions uniquely", async () => {
  const start = () => Bun.spawn(["bun", OPS, "mcp"], { env: env as any, cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const a = start(), b = start();
  const reader = (p: any) => { const r = p.stdout.getReader(); let buf = ""; const dec = new TextDecoder();
    return async () => { for (;;) { const i = buf.indexOf("\n"); if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); return JSON.parse(l); } const { value, done } = await r.read(); if (done) throw new Error("eof"); buf += dec.decode(value); } }; };
  const ra = reader(a), rb = reader(b);
  const call = async (p: any, read: any, id: number, method: string, params: any = {}) => { p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); p.stdin.flush(); return read(); };
  try {
    const init = await call(a, ra, 1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(init.result.serverInfo.name).toBe("ops");
    expect(init.result.instructions).toContain("session");
    await call(b, rb, 1, "initialize", { protocolVersion: "2025-06-18" });
    const list = await call(a, ra, 2, "tools/list");
    expect(list.result.tools.map((t: any) => t.name)).toContain("send");
    const who = (await call(a, ra, 3, "tools/call", { name: "whoami", arguments: {} })).result.content[0].text;
    const whoB = (await call(b, rb, 3, "tools/call", { name: "whoami", arguments: {} })).result.content[0].text;
    expect(who).not.toBe(whoB);
    expect(whoB).toMatch(/-2 /);
    await call(b, rb, 4, "tools/call", { name: "rename", arguments: { name: "bravo" } });
    const sent = await call(a, ra, 5, "tools/call", { name: "send", arguments: { to: "bravo", kind: "request", ref: "x.md", body: "please look" } });
    expect(sent.result.content[0].text).toMatch(/sent #\d+ to bravo/);
    const w = await call(b, rb, 6, "tools/call", { name: "watch", arguments: { timeout_s: 5 } });
    expect(w.result.content[0].text).toContain("please look");
    const bad = await call(a, ra, 7, "tools/call", { name: "send", arguments: { to: "bravo", kind: "nope" } });
    expect(bad.result.isError).toBe(true);
    // The user answers an ask by telling any session; it relays their words and records who carried them.
    const ask = ops(["ask", "ship the merge?"], "lander").out.match(/#(\d+)/)![1];
    expect(ops(["answer", ask, "yes"], "lander").code).not.toBe(0);
    const ans = await call(b, rb, 8, "tools/call", { name: "answer", arguments: { id: Number(ask), answer: "yes, merge" } });
    expect(ans.result.content[0].text).toContain(`ask #${ask} closed`);
    expect(ops(["asks", "--all"]).out).toContain("yes, merge (user via bravo)");
  } finally { a.kill(); b.kill(); }
}, 30000);

test("prompt hook shows each new open ask once per session", () => {
  const q = ops(["ask", "use the new palette?"], "cinema").out.match(/#(\d+)/)![1];
  const first = ops(["hook", "prompt"], undefined, JSON.stringify({ session_id: "s1" })).out;
  expect(first).toContain(`#${q} from cinema: use the new palette?`);
  expect(ops(["hook", "prompt"], undefined, JSON.stringify({ session_id: "s1" })).out).toBe("");
  expect(ops(["hook", "prompt"], undefined, JSON.stringify({ session_id: "s2" })).out).toContain(`#${q}`);
  ops(["answer", q, "no"]);
});

test("open inside a host app hands back the line to run in its own tab", () => {
  const r = Bun.spawnSync(["bun", OPS, "open", "painter", "--in", dir, "paint"], { env: { ...env, TERM_PROGRAM: "someapp" } as any, cwd: dir });
  const out = r.stdout.toString();
  expect(out).toContain("runs inside someapp");
  expect(out).toContain("painter");
  const plain = Bun.spawnSync(["bun", OPS, "open", "painter", "--in", dir, "--dry-run"], { env: { ...env, TERM_PROGRAM: "iTerm.app" } as any, cwd: dir }).stdout.toString();
  expect(plain).toContain("open: would run");
});

test("name@machine scopes a message; --as acts as a session", () => {
  ops(["send", "zed@elsewhere", "note", "-", "not here"], "alpha");
  ops(["send", "zed", "note", "-", "anywhere"], "alpha");
  const got = ops(["inbox", "--peek", "--as", "zed"]).out;
  expect(got).toContain("anywhere");
  expect(got).not.toContain("not here");
});

test("hooks deliver arrivals to the session Claude Code runs; stop hook keeps it going", async () => {
  const p = Bun.spawn(["bun", OPS, "mcp"], { env: { ...env, OPS_TAB: "hooked", CLAUDE_CODE_SESSION_ID: "cs-1" } as any, cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const r = p.stdout.getReader(); const dec = new TextDecoder(); let buf = "";
  const call = async (id: number, method: string, params: any = {}) => {
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); p.stdin.flush();
    for (;;) { const i = buf.indexOf("\n"); if (i >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); return JSON.parse(l); } const { value, done } = await r.read(); if (done) throw new Error("eof"); buf += dec.decode(value); }
  };
  try {
    await call(1, "initialize", { protocolVersion: "2025-06-18" });
    const bg = (await call(2, "tools/call", { name: "watch", arguments: { background: true } })).result.content[0].text;
    expect(bg).toContain("watch --as hooked");
    expect(ops(["hook", "stop"], undefined, JSON.stringify({ session_id: "cs-1" })).out).toBe("");
    ops(["send", "hooked", "request", "a.md", "look at this"], "alpha");
    const stop = JSON.parse(ops(["hook", "stop"], undefined, JSON.stringify({ session_id: "cs-1" })).out);
    expect(stop.decision).toBe("block");
    expect(stop.reason).toContain("look at this");
    expect(ops(["hook", "stop"], undefined, JSON.stringify({ session_id: "cs-1" })).out).toBe("");
    // Unknown Claude session id: the one live ops session in that folder.
    ops(["send", "hooked", "note", "-", "second"], "alpha");
    expect(ops(["hook", "prompt"], undefined, JSON.stringify({ session_id: "cs-2", cwd: dir })).out).toContain("second");
    const st = ops(["status"]).out;
    expect(st).toContain("hooked");
    expect(st).toContain("open asks");
  } finally { p.kill(); }
}, 30000);
