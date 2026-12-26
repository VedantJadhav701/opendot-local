// Runs the test files side by side, each in its own process with its own empty data folder.
//   pnpm test              everything
//   pnpm test harness      only files whose path contains "harness"
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const find = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? find(full) : e.name.endsWith(".test.ts") ? [full.replaceAll("\\", "/")] : [];
  });

// Manual scripts: they need the internet, or a real model.
const MANUAL = new Set(["src/server/agent/item5.test.ts"]);
const wanted = process.argv.slice(2);
const files = ["src", "bench"].flatMap(find).filter((f) => (wanted.length ? wanted.some((w) => f.includes(w)) : !MANUAL.has(f)));
const LIMIT_MS = 180_000;

// Ask npx for tsx once and start node with the same options after that; starting npx for every file is slow.
const probe = JSON.parse(execSync('npx tsx -p "JSON.stringify(process.execArgv)"', { encoding: "utf8" }).trim().split("\n").pop());
const tsx = probe.slice(0, probe.indexOf("--print"));

function run(file) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const env = { ...process.env };
    delete env.DOTS_DATA_DIR; // each file gets its own throwaway folder from the shim
    const child = spawn(process.execPath, [...tsx, "--require", "./scripts/shim-server-only.cjs", file], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => {
      out += `\nStopped after ${LIMIT_MS / 1000} seconds.`;
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      else child.kill("SIGKILL");
    }, LIMIT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ file, code, out, ms: Date.now() - startedAt });
    });
  });
}

const queue = [...files];
const results = [];
const startedAt = Date.now();
await Promise.all(
  Array.from({ length: Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2))) }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const r = await run(file);
      results.push(r);
      const passed = (r.out.match(/PASS/g) ?? []).length;
      console.log(`${r.code === 0 ? "ok  " : "FAIL"} ${file} (${passed} checks, ${(r.ms / 1000).toFixed(1)}s)`);
    }
  }),
);
const failed = results.filter((r) => r.code !== 0);
for (const r of failed) console.log(`\n===== ${r.file} (exit ${r.code})\n${r.out.slice(-4000)}`);
const checks = results.reduce((n, r) => n + (r.out.match(/PASS/g) ?? []).length, 0);
console.log(`\n${results.length - failed.length} of ${results.length} files passed, ${checks} checks, ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
process.exit(failed.length || !files.length ? 1 : 0);
