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
};

function ops(args: string[], tab?: string, stdin?: string) {
  const e: Record<string, string | undefined> = { ...env };
  if (tab) e.OPS_TAB = tab; else delete e.OPS_TAB;
  const r = Bun.spawnSync(["bun", OPS, ...args], { env: e as any, cwd: dir, stdin: stdin ? Buffer.from(stdin) : "ignore" });
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

test("identity is required", () => {
  const r = ops(["state", "set", "x"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("OPS_TAB");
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
