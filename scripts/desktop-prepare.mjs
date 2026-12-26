// Finish .next/standalone for the desktop app: copy the static assets the minimal server serves,
// and the full Playwright packages (tracing only picks up the files it can see being required).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, ".next/standalone");
if (!fs.existsSync(path.join(out, "server.js"))) throw new Error("Run `next build` first (output: standalone).");

fs.cpSync(path.join(root, "public"), path.join(out, "public"), { recursive: true });
fs.cpSync(path.join(root, ".next/static"), path.join(out, ".next/static"), { recursive: true });
if (fs.existsSync(path.join(root, "packs"))) {
  fs.cpSync(path.join(root, "packs"), path.join(out, "packs"), { recursive: true });
}

const require = createRequire(path.join(root, "package.json"));

function getPackageDir(pkgName) {
  const directPath = path.join(root, "node_modules", pkgName);
  if (fs.existsSync(directPath)) return fs.realpathSync(directPath);

  const pnpmDir = path.join(root, "node_modules/.pnpm");
  if (fs.existsSync(pnpmDir)) {
    const escaped = pkgName.replace("/", "+");
    for (const d of fs.readdirSync(pnpmDir)) {
      if (d.startsWith(escaped + "@")) {
        const candidate = path.join(pnpmDir, d, "node_modules", pkgName);
        if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
      }
    }
  }

  try {
    const resolved = require.resolve(pkgName);
    let curr = path.dirname(resolved);
    while (curr && curr !== path.dirname(curr)) {
      if (fs.existsSync(path.join(curr, "package.json"))) return fs.realpathSync(curr);
      curr = path.dirname(curr);
    }
  } catch {}
  return null;
}

const EXTERNALS = ["playwright", "playwright-core", "pdf-parse", "pdfjs-dist", "@swc/helpers", "@next/env"];
const nextNodeModules = path.join(out, ".next/node_modules");

for (const pkg of EXTERNALS) {
  try {
    const realDir = getPackageDir(pkg);
    if (!realDir) {
      console.warn(`Could not resolve directory for ${pkg}`);
      continue;
    }
    
    const destRoot = path.join(out, "node_modules", pkg);
    const destRootReal = fs.existsSync(destRoot) ? fs.realpathSync(destRoot) : destRoot;
    if (realDir !== destRootReal) {
      fs.cpSync(realDir, destRoot, { recursive: true, dereference: true });
    }

    if (fs.existsSync(nextNodeModules)) {
      const destNext = path.join(nextNodeModules, pkg);
      const destNextReal = fs.existsSync(destNext) ? fs.realpathSync(destNext) : destNext;
      if (realDir !== destNextReal) {
        fs.cpSync(realDir, destNext, { recursive: true, dereference: true });
      }
    }
    console.log(`copied ${pkg} to standalone node_modules & .next/node_modules`);
  } catch (err) {
    console.warn(`Could not copy ${pkg}:`, err.message);
  }
}

const nextDir = fs.realpathSync(path.dirname(require.resolve("next/package.json")));
fs.cpSync(path.join(nextDir, "dist/compiled/next-server"), path.join(out, path.relative(root, nextDir), "dist/compiled/next-server"), {
  recursive: true,
  filter: (src) => fs.statSync(src).isDirectory() || /\.prod\.js$/.test(src),
});
console.log("copied next/dist/compiled/next-server (production runtimes)");

// Playwright mentions electron, so tracing drags it in; the app already runs inside Electron.
const pnpmDir = path.join(out, "node_modules/.pnpm");
for (const d of fs.existsSync(pnpmDir) ? fs.readdirSync(pnpmDir) : []) if (/^electron(-builder)?@/.test(d)) fs.rmSync(path.join(pnpmDir, d), { recursive: true, force: true });
fs.rmSync(path.join(out, "node_modules/electron"), { recursive: true, force: true });

// Packages copied whole (above, or by Next for server externals such as pino) can still miss their
// own dependencies: Next copies a package without the pnpm folder its dependencies sit beside.
// Check every package the server can load and copy in any dependency it cannot find.
function readPkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}
// Node looks from the package's real folder; links that point outside the server folder are copied
// as plain folders when packaged, so look from where the package sits too.
function findsDep(fromDir, dep) {
  for (const start of new Set([fs.realpathSync(fromDir), fromDir])) {
    for (let d = start; d.startsWith(out) && d !== path.dirname(d); d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, "node_modules", dep, "package.json"))) return true;
    }
  }
  return false;
}
// Where the package came from in this project's pnpm store, so the right version of a dependency is copied.
function sourceOf(name, version) {
  const store = path.join(root, "node_modules/.pnpm");
  const prefix = `${name.replace("/", "+")}@${version}`;
  for (const d of fs.existsSync(store) ? fs.readdirSync(store) : []) {
    if (d === prefix || d.startsWith(prefix + "_") || d.startsWith(prefix + "(")) return path.join(store, d, "node_modules", name);
  }
  return null;
}
function packageDirsIn(nm) {
  const dirs = [];
  for (const e of fs.existsSync(nm) ? fs.readdirSync(nm) : []) {
    if (e === ".pnpm" || e === ".bin") continue;
    if (e.startsWith("@")) for (const s of fs.readdirSync(path.join(nm, e))) dirs.push(path.join(nm, e, s));
    else dirs.push(path.join(nm, e));
  }
  return dirs;
}
const queue = [...packageDirsIn(path.join(out, ".next/node_modules")), ...packageDirsIn(path.join(out, "node_modules"))];
const seen = new Set();
while (queue.length) {
  const dir = queue.shift();
  if (seen.has(dir)) continue;
  seen.add(dir);
  const pkg = readPkg(dir);
  if (!pkg) continue;
  for (const dep of Object.keys(pkg.dependencies || {})) {
    if (findsDep(dir, dep)) continue;
    const src = sourceOf(pkg.name, pkg.version);
    const from = src && fs.existsSync(path.join(path.dirname(src), dep)) ? fs.realpathSync(path.join(path.dirname(src), dep)) : getPackageDir(dep);
    if (!from) {
      console.warn(`${pkg.name} needs ${dep}, which is not installed`);
      continue;
    }
    const dest = path.join(out, "node_modules", dep);
    if (fs.existsSync(dest)) {
      console.warn(`${pkg.name} cannot reach ${dep} although it is in node_modules`);
      continue;
    }
    fs.cpSync(from, dest, { recursive: true, dereference: true });
    console.log(`copied ${dep} (needed by ${pkg.name})`);
    queue.push(dest);
  }
}

// Keep only what the server runs.
const KEEP = new Set([".next", "node_modules", "public", "server.js", "package.json", "packs"]);
for (const entry of fs.readdirSync(out)) if (!KEEP.has(entry)) fs.rmSync(path.join(out, entry), { recursive: true, force: true });

const app = path.join(root, ".desktop/server");
fs.rmSync(app, { recursive: true, force: true });
fs.mkdirSync(path.dirname(app), { recursive: true });

fs.cpSync(out, app, { recursive: true, dereference: false });

console.log("desktop server ready:", path.relative(root, app));
