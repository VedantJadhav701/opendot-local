import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `n` notifications arrived (up to 5 s), then a little longer to catch any extra ones. */
async function arrived(got: unknown[], n: number) {
  for (let i = 0; i < 100 && got.length < n; i++) await wait(50);
  await wait(300);
}

async function main() {
  process.env.DOTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "odl-push-"));

  // A stand-in ntfy server that records what it receives.
  const got: { auth?: string; body: Record<string, unknown> }[] = [];
  const ntfy = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      got.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((r) => ntfy.listen(0, "127.0.0.1", () => r()));
  const server = `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}`;

  const { installFetchLogger } = await import("../net/netlog");
  installFetchLogger();
  const { emit } = await import("../bus");
  const push = await import("./push");

  const first = push.loadPush();
  assert.equal(first.enabled, false);
  assert.equal(push.loadPush().topic, first.topic, "the topic shown is the one kept");
  assert.ok(first.topic.length >= 24);
  assert.throws(() => push.savePush({ ...first, server: "http://ntfy.example.com" }), /https/);
  assert.throws(() => push.savePush({ ...first, topic: "short" }), /16 to 64/);
  console.log("PASS: a long random topic is made once; unsafe settings are refused");

  emit({ type: "notify", dotId: "dot_1", title: "Scout needs you", body: "Needs your approval: Send email to bob" });
  await wait(200);
  assert.equal(got.length, 0, "nothing is sent while turned off");

  push.savePush({ ...first, server, enabled: true });
  push.startPhonePush();
  push.startPhonePush(); // starting twice must not send twice
  emit({ type: "notify", dotId: "dot_1", title: "Scout needs you", body: "Needs your approval: Send email to bob" });
  emit({ type: "notify", dotId: "dot_1", title: "Scout", body: "Here is your summary of the secret plan" });
  await arrived(got, 1);
  assert.equal(got.length, 1, `only the approval is sent; finished tasks are off by default (last error: ${push.pushView().lastError})`);
  const sent = got[0].body;
  assert.equal(sent.topic, first.topic);
  assert.equal(sent.title, "Scout needs you");
  assert.equal(sent.priority, 4);
  assert.ok(!JSON.stringify(sent).includes("bob"), "details stay on the laptop by default");
  assert.equal(sent.click, undefined, "no link when no phone is paired");
  console.log("PASS: approvals notify, without details, and only once");

  push.savePush({ ...push.loadPush(), finished: true, details: true, token: "tk_123" });
  emit({ type: "notify", dotId: "dot_1", title: "Scout", body: "Here is your summary" });
  await arrived(got, 2);
  assert.equal(got.length, 2);
  assert.equal(got[1].body.message, "Here is your summary");
  assert.equal(got[1].body.priority, 3);
  assert.equal(got[1].auth, "Bearer tk_123");
  assert.equal(push.pushView().hasToken, true);
  assert.ok(!JSON.stringify(push.pushView()).includes("tk_123"), "the token is never sent to the browser");
  console.log("PASS: finished tasks and details when asked; the token is sent only to the server");

  const { getSetting, setSetting } = await import("../db");
  assert.ok(!String(getSetting("phone_push")).includes(first.topic), "settings are stored sealed");
  setSetting("offline_mode", "1");
  await assert.rejects(push.sendPush({ ...push.loadPush(), server: "https://ntfy.sh" }, { title: "x", body: "", urgent: true }), /offline/i);
  assert.match(push.pushView().lastError ?? "", /offline/i, "the failure is shown in Settings");
  setSetting("offline_mode", "0");
  console.log("PASS: offline mode blocks notifications and says so");

  // With a paired phone, tapping the notification opens that dot's chat through the phone gateway.
  os.networkInterfaces = () => ({ "Wi-Fi": [{ address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.1.5/24" }] });
  const { seal } = await import("../vault");
  const now = new Date().toISOString();
  setSetting("phone", seal(JSON.stringify({ enabled: true, devices: [{ id: "d1", name: "iPhone", tokenHash: "x", createdAt: now, lastSeen: now }] })));
  const { PHONE_PORT } = await import("./gateway");
  emit({ type: "notify", dotId: "dot_9", title: "Atlas needs you", body: "Needs your approval: Comment on issue" });
  await arrived(got, 3);
  assert.equal(got[2].body.click, `https://192.168.1.5:${PHONE_PORT}/dots/dot_9`);
  console.log("PASS: tapping the notification opens the dot's chat on the paired phone");
  ntfy.close();
}

main().then(
  () => setTimeout(() => process.exit(0), 200),
  (err) => {
    console.error(err);
    setTimeout(() => process.exit(1), 200);
  },
);
