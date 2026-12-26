// Publish the installer in dist/ as a GitHub release for the version in package.json.
//   pnpm desktop:release --dry-run     check everything, publish nothing
//   pnpm desktop:release               asks for a token (or set GITHUB_TOKEN)
//   pnpm desktop:release --git-login   use the GitHub sign-in git already has on this computer
// The release stays a draft until the upload has been checked, so nobody can download half a file.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";

const root = path.resolve(import.meta.dirname, "..");
const REPO = "VedantJadhav701/opendot-local";
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const tag = `v${version}`;
const name = `OpenDot-local-Setup-${version}.exe`;
const exe = path.join(root, "dist", name);
const notesFile = path.join(root, "docs", "releases", `${tag}.md`);
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

async function findToken() {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv.trim();
  if (process.argv.includes("--git-login")) {
    const out = execFileSync("git", ["credential", "fill"], { cwd: root, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8" });
    return out.match(/^password=(.*)$/m)?.[1].trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question("GitHub token with write access to this repository: ", (a) => (rl.close(), resolve(a.trim()))));
}

async function api(token, method, url, body) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${url}`, {
    method,
    headers: { Accept: "application/vnd.github+json", "User-Agent": "opendot-release", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${url}: ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

async function upload(token, releaseId, size) {
  let answer;
  const done = new Promise((resolve) => (answer = resolve));
  const req = https.request(`https://uploads.github.com/repos/${REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "Content-Length": size, "User-Agent": "opendot-release" },
  }, answer);
  let sent = 0;
  let shown = 0;
  const file = fs.createReadStream(exe);
  file.on("data", (chunk) => {
    sent += chunk.length;
    const tenth = Math.floor((sent / size) * 10);
    if (tenth > shown) console.log(`  uploaded ${(shown = tenth) * 10}%`);
  });
  const res = await Promise.race([done, pipeline(file, req).then(() => done)]);
  let text = "";
  for await (const chunk of res) text += chunk;
  if (res.statusCode !== 201) throw new Error(`Upload failed (${res.statusCode}): ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function main() {
  const dry = process.argv.includes("--dry-run");
  const problems = [];
  if (!fs.existsSync(exe)) throw new Error(`${exe} is missing. Run pnpm desktop:build:win first.`);
  if (!fs.existsSync(notesFile)) throw new Error(`Write the release notes first: ${notesFile}`);
  const { size, mtimeMs } = fs.statSync(exe);
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(exe)) hash.update(chunk);
  const sha256 = hash.digest("hex");

  git("fetch", "-q", "origin", "main");
  const commit = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=no")) problems.push("there are uncommitted changes");
  if (commit !== git("rev-parse", "origin/main")) problems.push("the latest commit is not on GitHub's main yet");
  const lastAppChange = Number(git("log", "-1", "--format=%ct", "--", "src", "electron", "packs", "public", "package.json", "pnpm-lock.yaml")) * 1000;
  if (lastAppChange > mtimeMs) problems.push("the app changed after this installer was built");
  if (await api(null, "GET", `/releases/tags/${tag}`)) problems.push(`${tag} is already published`);

  console.log(`${name}\n  ${(size / 1e6).toFixed(0)} MB, built ${new Date(mtimeMs).toLocaleString()}\n  sha256 ${sha256}\n  release ${tag} at commit ${commit.slice(0, 7)}`);
  for (const p of problems) console.log(`  problem: ${p}`);
  if (dry) return console.log("Dry run: nothing was published.");
  if (problems.length) throw new Error("Nothing was published.");

  const token = await findToken();
  if (!token) throw new Error("No GitHub token given.");
  const body = `${fs.readFileSync(notesFile, "utf8").trim()}\n\nSHA-256 of \`${name}\`:\n\`${sha256}\`\n`;
  const fields = { tag_name: tag, target_commitish: commit, name: `OpenDot-local ${tag}`, body };
  // Pick up our own draft if an earlier upload was cut off.
  const old = (await api(token, "GET", "/releases?per_page=100")).find((r) => r.draft && r.tag_name === tag);
  const draft = old ? await api(token, "PATCH", `/releases/${old.id}`, fields) : await api(token, "POST", "/releases", { ...fields, draft: true });
  for (const a of draft.assets) if (a.name === name) await api(token, "DELETE", `/releases/assets/${a.id}`);
  console.log("Draft ready. Uploading…");
  const asset = await upload(token, draft.id, size);
  if (asset.size !== size || (asset.digest && asset.digest !== `sha256:${sha256}`)) throw new Error("The uploaded file differs from the local one. The release is still a draft.");
  const live = await api(token, "PATCH", `/releases/${draft.id}`, { draft: false, make_latest: "true" });
  console.log(`Published: ${live.html_url}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
