// The phone gateway: an HTTPS listener on the Wi-Fi that lets paired phones use the app.
// The app itself only listens on 127.0.0.1. The gateway answers only phones that hold a device
// token (given out once, by scanning a QR code shown on the laptop) and forwards their requests
// to the app as if they came from this computer, marked with x-opendot-remote.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { Socket } from "node:net";
import { getSetting, setSetting } from "../db";
import { seal, unseal } from "../vault";
import { makeCertificate, publicKeyPin, type Certificate } from "./cert";

export const PHONE_PORT = Number(process.env.OPEN_DOT_PHONE_PORT || 3101);
const APP_PORT = Number(process.env.PORT || 3100);
// Only for testing on one machine: OPEN_DOT_PHONE_HOST=127.0.0.1 keeps the gateway off the network.
const PHONE_HOST = process.env.OPEN_DOT_PHONE_HOST || "0.0.0.0";
const COOKIE = "od_device";
const CODE_MINUTES = 10;
/** Set by the gateway on every forwarded request. Requests without it came from this computer. */
export const REMOTE_HEADER = "x-opendot-remote";

export type Device = { id: string; name: string; tokenHash: string; createdAt: string; lastSeen: string };
type Saved = { enabled: boolean; devices: Device[]; cert?: Certificate };
export type PhoneStatus = {
  enabled: boolean;
  running: boolean;
  error: string | null;
  addresses: string[];
  port: number;
  fingerprint: string | null;
  devices: { id: string; name: string; createdAt: string; lastSeen: string }[];
};

// One gateway per process, also across module copies (dev reloads, separate server bundles).
type State = { server: https.Server | null; error: string | null; codes: Map<string, number>; sockets: Map<string, Set<Socket>>; seenSaved: Map<string, number> };
const g = globalThis as typeof globalThis & { __odPhone?: State };
const state: State = (g.__odPhone ??= { server: null, error: null, codes: new Map(), sockets: new Map(), seenSaved: new Map() });

const KEY = "phone";
function load(): Saved {
  const raw = getSetting(KEY);
  if (!raw) return { enabled: false, devices: [] };
  try {
    return JSON.parse(unseal(raw)) as Saved;
  } catch {
    return { enabled: false, devices: [] };
  }
}
function save(s: Saved) {
  setSetting(KEY, seal(JSON.stringify(s)));
}
const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** This computer's addresses on the local network, the most likely home Wi-Fi first. */
export function lanAddresses(): string[] {
  const found: { ip: string; score: number }[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      const virtual = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|Loopback|vboxnet|utun|bridge/i.test(name);
      const home = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      found.push({ ip: a.address, score: (virtual ? 0 : 2) + (home ? 1 : 0) });
    }
  }
  return found.sort((x, y) => y.score - x.score).map((f) => f.ip);
}

/** A certificate that covers the current addresses and is not about to run out. */
function certificate(s: Saved): Certificate {
  const hosts = ["localhost", "127.0.0.1", ...lanAddresses()];
  const c = s.cert;
  const fresh = c && new Date(c.expires).getTime() - Date.now() > 30 * 24 * 60 * 60 * 1000;
  if (c && fresh && hosts.every((h) => c.hosts.includes(h))) return c;
  // Keep the same key, so phone apps that pinned it keep working after a renewal or a new Wi-Fi address.
  s.cert = makeCertificate(hosts, new Date(), c?.key);
  save(s);
  return s.cert;
}

function page(res: http.ServerResponse, status: number, title: string, body: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
  res.end(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
      `<body style="font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1.5rem;color:#222">` +
      `<h1 style="font-size:20px">${title}</h1><p>${body}</p></body>`,
  );
}

function cookieToken(req: http.IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return null;
}

function deviceName(ua: string): string {
  if (/OpenDotApp/.test(ua)) return "OpenDot app (Android)";
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  return "Phone";
}

function pair(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const code = url.searchParams.get("code") ?? "";
  const expires = state.codes.get(code);
  if (!code || !expires || expires < Date.now()) {
    if (code) state.codes.delete(code);
    return page(res, 403, "This pairing code no longer works", "Codes work once and for 10 minutes. On your laptop, open Settings → Phone and make a new one.");
  }
  state.codes.delete(code);
  const token = crypto.randomBytes(32).toString("base64url");
  const s = load();
  const now = new Date().toISOString();
  s.devices.push({ id: crypto.randomUUID(), name: deviceName(req.headers["user-agent"] ?? ""), tokenHash: hash(token), createdAt: now, lastSeen: now });
  save(s);
  res.writeHead(302, {
    // Lax, not Strict: a tap on a notification link comes from another site (ntfy) and must still be signed in.
    // Changes from other sites are refused in handle() instead.
    "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${400 * 24 * 60 * 60}`,
    Location: "/",
    "Cache-Control": "no-store",
  });
  res.end();
}

// The OpenDot Android app, for phones to install before pairing. It is public (open source), so no pairing is needed.
export function phoneAppFile(): string | null {
  const file = process.env.OPEN_DOT_APK || path.join(process.cwd(), "public", "opendot.apk");
  return fs.existsSync(file) ? file : null;
}

function phoneApp(req: http.IncomingMessage, res: http.ServerResponse) {
  const file = phoneAppFile();
  if (!file) return page(res, 404, "The phone app is not in this build", "Use OpenDot in your phone's browser instead: scan the pairing code on the laptop.");
  res.writeHead(200, {
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Disposition": 'attachment; filename="OpenDot.apk"',
    "Content-Length": fs.statSync(file).size,
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

function seen(s: Saved, d: Device) {
  // Save at most every 5 minutes per device.
  if (Date.now() - (state.seenSaved.get(d.id) ?? 0) < 5 * 60 * 1000) return;
  state.seenSaved.set(d.id, Date.now());
  d.lastSeen = new Date().toISOString();
  save(s);
}

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization"]);

const DEV = process.env.NODE_ENV !== "production";

function forwardHeaders(req: http.IncomingMessage, device: Device, local: string): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP.has(k) || k.startsWith("x-forwarded-") || k === REMOTE_HEADER || k === "host" || k === "origin" || k === "cookie") continue;
    headers[k] = v;
  }
  headers.host = local;
  if (req.headers.origin) headers.origin = `http://${local}`;
  const cookies = (req.headers.cookie ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(`${COOKIE}=`));
  if (cookies.length) headers.cookie = cookies.join("; ");
  headers[REMOTE_HEADER] = device.id;
  return headers;
}

function forward(req: http.IncomingMessage, res: http.ServerResponse, device: Device) {
  const headers = forwardHeaders(req, device, `127.0.0.1:${APP_PORT}`);
  const upstream = http.request({ host: "127.0.0.1", port: APP_PORT, method: req.method, path: req.url, headers }, (up) => {
    const out: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k)) out[k] = v;
    const loc = up.headers.location;
    if (loc) out.location = loc.replace(/^https?:\/\/(127\.0\.0\.1|localhost):\d+/, "");
    res.writeHead(up.statusCode ?? 502, out);
    res.flushHeaders(); // live updates (server-sent events) must not wait for a buffer to fill
    up.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) page(res, 502, "OpenDot is starting", "The app on your laptop is not answering yet. Try again in a moment.");
    else res.destroy();
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "/", "https://phone.invalid");
  if (url.pathname === "/pair") return pair(req, res, url);
  if (url.pathname === "/opendot.apk" && (req.method === "GET" || req.method === "HEAD")) return phoneApp(req, res);
  // Anything that changes something must come from the app's own pages, never from another site.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if ((origin && origin !== `https://${req.headers.host}`) || req.headers["sec-fetch-site"] === "cross-site") {
      return page(res, 403, "Blocked", "Another website tried to act in OpenDot on your behalf.");
    }
  }
  const device = pairedDevice(req);
  if (!device)
    return page(
      res,
      401,
      "This phone is not paired",
      "On your laptop, open OpenDot → Settings → Phone, choose “Pair a phone” and scan the code. If you already paired, open this page in the same browser you paired with.",
    );
  track(device, req.socket);
  forward(req, res, device);
}

function pairedDevice(req: http.IncomingMessage): Device | undefined {
  const token = cookieToken(req);
  if (!token) return undefined;
  const s = load();
  const device = s.devices.find((d) => d.tokenHash === hash(token));
  if (device) seen(s, device);
  return device;
}

// Remember the connection so removing the device closes it, including live updates.
function track(device: Device, sock: Socket) {
  let set = state.sockets.get(device.id);
  if (!set) state.sockets.set(device.id, (set = new Set()));
  set.add(sock);
  sock.once("close", () => set.delete(sock));
}

function listen(s: Saved) {
  if (state.server) return;
  const c = certificate(s);
  const server = https.createServer({ key: c.key, cert: c.cert, minVersion: "TLSv1.2" }, handle);
  server.on("error", (err: NodeJS.ErrnoException) => {
    state.error = err.code === "EADDRINUSE" ? `Port ${PHONE_PORT} is already used by another program.` : err.message;
    state.server = null;
  });
  // No WebSocket tunnels through the gateway, except the dev server's own hot-reload socket:
  // in `next dev` the page does not start without it.
  server.on("upgrade", (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    const device = DEV && pairedDevice(req);
    if (!device || !req.url?.startsWith("/_next/") || req.headers.origin !== `https://${req.headers.host}`) return socket.destroy();
    track(device, socket);
    const local = `127.0.0.1:${APP_PORT}`;
    const headers = forwardHeaders(req, device, local);
    headers.connection = "Upgrade";
    headers.upgrade = req.headers.upgrade;
    const upstream = http.request({ host: "127.0.0.1", port: APP_PORT, method: req.method, path: req.url, headers });
    upstream.on("upgrade", (up, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${up.statusCode} ${up.statusMessage}`];
      for (let i = 0; i < up.rawHeaders.length; i += 2) lines.push(`${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}`);
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.pipe(socket).pipe(upSocket);
      upSocket.on("error", () => socket.destroy());
      socket.on("error", () => upSocket.destroy());
      socket.on("close", () => upSocket.destroy());
    });
    upstream.on("response", () => socket.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  server.listen(PHONE_PORT, PHONE_HOST, () => {
    state.error = null;
  });
  state.server = server;
}

function close() {
  state.server?.close();
  state.server?.closeAllConnections();
  state.server = null;
  state.codes.clear();
}

/** Called at startup. */
export function startPhoneGateway() {
  const s = load();
  if (s.enabled) listen(s);
}

export function setPhoneEnabled(on: boolean) {
  const s = load();
  s.enabled = on;
  save(s);
  if (on) listen(s);
  else close();
}

/** A one-time pairing link for the QR code, valid for 10 minutes. */
export function newPairingLink(address: string): string {
  const s = load();
  if (!s.enabled) throw new Error("Turn on phone access first.");
  if (!lanAddresses().includes(address)) throw new Error("That address is not on this computer any more.");
  // The certificate must name the address the phone will use.
  const c = certificate(s);
  state.server?.setSecureContext({ key: c.key, cert: c.cert, minVersion: "TLSv1.2" });
  for (const [code, exp] of state.codes) if (exp < Date.now()) state.codes.delete(code);
  const code = crypto.randomBytes(16).toString("base64url");
  state.codes.set(code, Date.now() + CODE_MINUTES * 60 * 1000);
  // pin lets the OpenDot phone app trust this computer without a warning; browsers ignore it.
  return `https://${address}:${PHONE_PORT}/pair?code=${code}&pin=${c.pin ?? publicKeyPin(c.cert)}`;
}

export function removeDevice(id: string) {
  const s = load();
  s.devices = s.devices.filter((d) => d.id !== id);
  save(s);
  for (const sock of state.sockets.get(id) ?? []) sock.destroy();
  state.sockets.delete(id);
}

export function phoneStatus(): PhoneStatus {
  const s = load();
  return {
    enabled: s.enabled,
    running: Boolean(state.server?.listening),
    error: state.error,
    addresses: lanAddresses(),
    port: PHONE_PORT,
    fingerprint: s.cert?.fingerprint ?? null,
    devices: s.devices.map(({ id, name, createdAt, lastSeen }) => ({ id, name, createdAt, lastSeen })),
  };
}
