import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string; cert: crypto.X509Certificate | null };

function request(port: number, p: string, opts: { cookie?: string; method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: "127.0.0.1", port, path: p, method: opts.method ?? "GET", rejectUnauthorized: false, agent: false, headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers } },
      (res) => {
        const peer = (res.socket as import("node:tls").TLSSocket).getPeerX509Certificate?.() ?? null;
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, cert: peer }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  process.env.DOTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "odl-phone-"));

  // The certificate is made without any library; check a TLS stack accepts it.
  const { makeCertificate } = await import("./cert");
  const c = makeCertificate(["localhost", "127.0.0.1", "192.168.1.5"]);
  const x = new crypto.X509Certificate(c.cert);
  assert.ok(x.verify(crypto.createPublicKey(c.key)), "self-signed signature checks out");
  assert.equal(x.checkIP("192.168.1.5"), "192.168.1.5");
  assert.equal(x.checkHost("localhost"), "localhost");
  assert.equal(x.checkIP("192.168.1.6"), undefined);
  assert.equal(x.ca, false);
  const days = (new Date(x.validTo).getTime() - Date.now()) / 86400000;
  assert.ok(days > 390 && days <= 397, `valid for ${days} days`);
  console.log("PASS: certificate is valid and names the right addresses");

  // Renewing keeps the key, so the phone app's pin still matches.
  const { publicKeyPin } = await import("./cert");
  const renewed = makeCertificate(["localhost", "192.168.1.9"], new Date(), c.key);
  assert.equal(renewed.pin, c.pin);
  assert.equal(publicKeyPin(renewed.cert), c.pin);
  assert.notEqual(renewed.fingerprint, c.fingerprint);
  assert.notEqual(makeCertificate(["localhost"]).pin, c.pin);
  assert.match(c.pin, /^[A-Za-z0-9_-]{43}$/);
  console.log("PASS: a renewed certificate keeps the key the phone app trusts");

  // A stand-in for the app: echoes what it was sent, streams on /events, redirects on /go.
  let streamClosed = false;
  const app = http.createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: hello\n\n");
      req.on("close", () => (streamClosed = true));
      return;
    }
    if (req.url === "/go") {
      res.writeHead(303, { Location: `http://127.0.0.1:${(app.address() as AddressInfo).port}/dots/x` });
      return res.end();
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers }));
  });
  app.on("upgrade", (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Remote: ${req.headers["x-opendot-remote"]}\r\n\r\n`);
    socket.on("data", (d) => socket.write(`echo:${d}`));
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", () => r()));
  process.env.PORT = String((app.address() as AddressInfo).port);
  const free = http.createServer();
  await new Promise<void>((r) => free.listen(0, "127.0.0.1", () => r()));
  const phonePort = (free.address() as AddressInfo).port;
  await new Promise((r) => free.close(r));
  process.env.OPEN_DOT_PHONE_PORT = String(phonePort);

  // Pretend this computer is on a home Wi-Fi.
  os.networkInterfaces = () => ({ "Wi-Fi": [{ address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.1.5/24" }] });

  const gw = await import("./gateway");
  assert.equal(gw.phoneStatus().enabled, false);
  assert.throws(() => gw.newPairingLink("192.168.1.5"), /Turn on/);
  gw.setPhoneEnabled(true);
  for (let i = 0; i < 50 && !gw.phoneStatus().running; i++) await wait(50);
  assert.ok(gw.phoneStatus().running, "gateway listens");

  const unpaired = await request(phonePort, "/");
  assert.equal(unpaired.status, 401);
  assert.ok(unpaired.cert?.checkIP("192.168.1.5"), "serves the certificate for the Wi-Fi address");
  assert.equal(unpaired.cert?.fingerprint256, gw.phoneStatus().fingerprint);
  assert.equal((await request(phonePort, "/settings", { cookie: "od_device=guess" })).status, 401);
  console.log("PASS: unpaired phones are turned away");

  assert.throws(() => gw.newPairingLink("10.9.9.9"), /not on this computer/);
  const link = new URL(gw.newPairingLink("192.168.1.5"));
  assert.equal(link.origin, `https://192.168.1.5:${phonePort}`);
  assert.equal(link.searchParams.get("pin"), publicKeyPin(unpaired.cert!.toString()), "the link carries the pin of the certificate actually served");
  const paired = await request(phonePort, link.pathname + link.search, { headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" } });
  assert.equal(paired.status, 302);
  const setCookie = String(paired.headers["set-cookie"]);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/, "Lax, so tapping a notification link from ntfy keeps the phone signed in");
  const cookie = setCookie.split(";")[0];
  assert.equal((await request(phonePort, link.pathname + link.search)).status, 403, "a code works only once");
  assert.equal(gw.phoneStatus().devices.length, 1);
  assert.equal(gw.phoneStatus().devices[0].name, "iPhone");
  assert.ok(!JSON.stringify(gw.phoneStatus()).includes(cookie.split("=")[1]), "the token is not stored or shown");
  console.log("PASS: pairing works once and gives a locked-down cookie");

  const viaApp = new URL(gw.newPairingLink("192.168.1.5"));
  const appPaired = await request(phonePort, viaApp.pathname + viaApp.search, { headers: { "user-agent": "Mozilla/5.0 (Linux; Android) Mobile OpenDotApp/0.3" } });
  assert.equal(appPaired.status, 302);
  assert.equal(gw.phoneStatus().devices[1].name, "OpenDot app (Android)");
  gw.removeDevice(gw.phoneStatus().devices[1].id);

  // The app itself can be downloaded before pairing.
  const apk = path.join(process.env.DOTS_DATA_DIR!, "test.apk");
  process.env.OPEN_DOT_APK = apk;
  assert.equal((await request(phonePort, "/opendot.apk")).status, 404, "not in this build");
  fs.writeFileSync(apk, "PK-not-really");
  process.env.OPEN_DOT_APK = apk;
  const got = await request(phonePort, "/opendot.apk");
  assert.equal(got.status, 200);
  assert.equal(got.headers["content-type"], "application/vnd.android.package-archive");
  assert.equal(got.body, "PK-not-really");
  assert.equal((await request(phonePort, "/opendot.apk", { method: "POST" })).status, 401, "only downloads are open");
  console.log("PASS: the phone app is named in the list and can be downloaded before pairing");

  // A page on another site cannot make the phone change anything, even with the cookie attached.
  const evil = await request(phonePort, "/settings", { cookie, method: "POST", headers: { origin: "https://evil.example" } });
  assert.equal(evil.status, 403);
  const sneaky = await request(phonePort, "/settings", { cookie, method: "POST", headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(sneaky.status, 403);
  console.log("PASS: changes coming from other websites are refused");

  const echoed = await request(phonePort, "/settings?x=1", {
    cookie: `${cookie}; theme=dark`,
    method: "POST",
    headers: { origin: `https://127.0.0.1:${phonePort}`, "x-opendot-remote": "forged", "x-forwarded-host": "evil.example" },
  });
  assert.equal(echoed.status, 200);
  const seen = JSON.parse(echoed.body) as { method: string; url: string; headers: Record<string, string> };
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/settings?x=1");
  assert.equal(seen.headers.host, `127.0.0.1:${process.env.PORT}`);
  assert.equal(seen.headers.origin, `http://127.0.0.1:${process.env.PORT}`);
  assert.equal(seen.headers["x-opendot-remote"], gw.phoneStatus().devices[0].id);
  assert.equal(seen.headers["x-forwarded-host"], undefined);
  assert.equal(seen.headers.cookie, "theme=dark", "the device token is not passed to the app");
  const go = await request(phonePort, "/go", { cookie });
  assert.equal(go.headers.location, "/dots/x");
  console.log("PASS: requests reach the app as local, marked as from the phone");

  // The dev server's hot-reload socket goes through for a paired phone (the page does not start without it); nothing else does.
  const own = `https://127.0.0.1:${phonePort}`;
  const tunnel = (p: string, headers: Record<string, string>) =>
    new Promise<string>((resolve) => {
      const req = https.request({ host: "127.0.0.1", port: phonePort, path: p, rejectUnauthorized: false, agent: false, headers: { connection: "Upgrade", upgrade: "websocket", ...headers } });
      req.on("upgrade", (res, socket) => {
        socket.write("ping");
        socket.once("data", (d) => {
          resolve(`${res.statusCode} ${res.headers["x-remote"]} ${d}`);
          socket.destroy();
        });
      });
      req.on("response", (res) => resolve(`http ${res.statusCode}`));
      req.on("error", () => resolve("refused"));
      req.end();
    });
  assert.equal(await tunnel("/_next/hmr?id=1", { cookie, origin: own }), `101 ${gw.phoneStatus().devices[0].id} echo:ping`);
  assert.equal(await tunnel("/_next/hmr?id=1", { origin: own }), "refused", "unpaired");
  assert.equal(await tunnel("/_next/hmr?id=1", { cookie, origin: "https://evil.example" }), "refused", "other site");
  assert.equal(await tunnel("/api/events", { cookie, origin: own }), "refused", "only dev-server sockets");
  console.log("PASS: only a paired phone's own dev hot-reload socket is let through");

  // Live updates arrive before the response ends, and removing the phone cuts them off.
  const first = await new Promise<string>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port: phonePort, path: "/events", rejectUnauthorized: false, agent: false, headers: { cookie } }, (res) => {
      res.once("data", (d) => resolve(String(d)));
      res.on("error", () => {});
    });
    req.on("error", reject);
    req.end();
  });
  assert.match(first, /hello/);
  gw.removeDevice(gw.phoneStatus().devices[0].id);
  for (let i = 0; i < 40 && !streamClosed; i++) await wait(50);
  assert.ok(streamClosed, "the open stream is closed when the phone is removed");
  assert.equal((await request(phonePort, "/", { cookie })).status, 401);
  console.log("PASS: live updates stream, and a removed phone is cut off at once");

  gw.setPhoneEnabled(false);
  await wait(100);
  await assert.rejects(request(phonePort, "/"), "nothing listens once turned off");
  console.log("PASS: turning it off closes the port");
  app.close();
}

main().then(
  () => setTimeout(() => process.exit(0), 300),
  (err) => {
    console.error(err);
    setTimeout(() => process.exit(1), 300);
  },
);
