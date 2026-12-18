// Build single-file ops binaries for each target into dist/, then write dist/SHA256SUMS.
import { mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
const targets: [string, string][] = [
  ["bun-windows-x64", "ops-windows-x64.exe"],
  ["bun-darwin-arm64", "ops-darwin-arm64"],
  ["bun-darwin-x64", "ops-darwin-x64"],
  ["bun-linux-x64", "ops-linux-x64"],
];
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
for (const [target, out] of targets) {
  const r = Bun.spawnSync(["bun", "build", "--compile", "--minify", `--target=${target}`, join(root, "src", "ops.ts"), "--outfile", join(dist, out)], { stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`build failed: ${target}`);
}
const sums = readdirSync(dist).filter((f) => f.startsWith("ops-")).sort()
  .map((f) => `${createHash("sha256").update(readFileSync(join(dist, f))).digest("hex")}  ${f}`);
writeFileSync(join(dist, "SHA256SUMS"), sums.join("\n") + "\n");
console.log(sums.join("\n"));
