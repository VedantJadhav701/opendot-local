// Notifications on the phone through ntfy (https://ntfy.sh, open source; the server can be your own).
// The laptop publishes to a secret topic that only the user's phone subscribes to. By default a
// notification says only which dot needs you; the message itself is included only if the user asks.
import crypto from "node:crypto";
import { getSetting, setSetting } from "../db";
import { seal, unseal } from "../vault";
import { onEvent } from "../bus";
import { lanAddresses, phoneStatus, PHONE_PORT } from "./gateway";

export type PushSettings = {
  enabled: boolean;
  server: string; // e.g. https://ntfy.sh
  topic: string;
  token: string | null; // for a server that requires sign-in
  finished: boolean; // also when a dot finishes, not only when it needs approval
  details: boolean; // include the message text
};
export type PushView = Omit<PushSettings, "token"> & { hasToken: boolean; lastError: string | null; lastSent: string | null };

const KEY = "phone_push";
type State = { lastError: string | null; lastSent: string | null; off?: () => void };
const g = globalThis as typeof globalThis & { __odPush?: State };
const state: State = (g.__odPush ??= { lastError: null, lastSent: null });

export function newTopic(): string {
  return `opendot-${crypto.randomBytes(18).toString("base64url").replace(/[-_]/g, "x")}`;
}

export function loadPush(): PushSettings {
  const raw = getSetting(KEY);
  if (raw) {
    try {
      return JSON.parse(unseal(raw)) as PushSettings;
    } catch {
      /* fall through to defaults */
    }
  }
  // Saved straight away, so the topic shown to the user is the one notifications go to.
  const fresh: PushSettings = { enabled: false, server: "https://ntfy.sh", topic: newTopic(), token: null, finished: false, details: false };
  savePush(fresh);
  return fresh;
}

export function savePush(next: PushSettings) {
  const server = new URL(next.server);
  if (server.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(server.hostname)) throw new Error("Use an https:// server address.");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(next.topic)) throw new Error("The topic must be 16 to 64 letters, digits, - or _ (long, so nobody can guess it).");
  setSetting(KEY, seal(JSON.stringify({ ...next, server: server.origin + server.pathname.replace(/\/+$/, "") })));
}

export function pushView(): PushView {
  const { token, ...rest } = loadPush();
  return { ...rest, hasToken: Boolean(token), lastError: state.lastError, lastSent: state.lastSent };
}

/** Where tapping the notification goes: the dot's chat through the phone gateway, if it is on. */
function clickUrl(dotId: string): string | undefined {
  const s = phoneStatus();
  const ip = lanAddresses()[0];
  if (!s.enabled || !s.devices.length || !ip) return undefined;
  return `https://${ip}:${PHONE_PORT}/dots/${encodeURIComponent(dotId)}`;
}

export async function sendPush(p: PushSettings, n: { title: string; body: string; dotId?: string; urgent: boolean }): Promise<void> {
  const { withNetReason } = await import("../net/netlog");
  const message = {
    topic: p.topic,
    title: n.title.slice(0, 120),
    message: p.details && n.body ? n.body.slice(0, 300) : n.urgent ? "Open OpenDot to approve or decline." : "Open OpenDot to see the result.",
    priority: n.urgent ? 4 : 3,
    tags: [n.urgent ? "raising_hand" : "white_check_mark"],
    ...(n.dotId && clickUrl(n.dotId) ? { click: clickUrl(n.dotId) } : {}),
  };
  try {
    const res = await withNetReason("phone_notify", n.dotId, () =>
      fetch(p.server, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(p.token ? { Authorization: `Bearer ${p.token}` } : {}) },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(10_000),
      }),
    );
    if (!res.ok) throw new Error(`The notification server answered ${res.status}${res.status === 401 || res.status === 403 ? " (check the access token)" : ""}.`);
    state.lastError = null;
    state.lastSent = new Date().toISOString();
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    throw err;
  }
}

/** Called at startup: forward the app's notifications to the phone. */
export function startPhonePush() {
  state.off?.();
  state.off = onEvent((ev) => {
    if (ev.type !== "notify") return;
    const p = loadPush();
    if (!p.enabled) return;
    const urgent = / needs you$/.test(ev.title);
    if (!urgent && !p.finished) return;
    void sendPush(p, { title: ev.title, body: ev.body, dotId: ev.dotId, urgent }).catch(() => {});
  });
}
