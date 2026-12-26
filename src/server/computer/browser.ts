import "server-only";
import path from "node:path";
import fs from "node:fs";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright";
import { DATA_DIR } from "../db";
import { emit } from "../bus";
import { clickScript, typeScript } from "./dom-actions";
import { loginRefusal } from "./login-guard";
import { validateUrlSafety } from "../agent/url-safety";
import { removeInjections } from "../context/chunker";
import * as repo from "../repo";

// Each dot gets its own persistent Chrome profile, so logins survive restarts. It always runs headless:
// the Computer tab streams its screen and forwards your mouse and keyboard when you take over.

export const SCREEN = { width: 1280, height: 800 };

// Bumped when sessions launched by older code must be replaced (v2: always headless; v1 could be a visible window).
const SESSION_V = 2;
type Session = { context: BrowserContext; lastShot: Buffer | null; shotAt: number; v?: number };
const g = globalThis as unknown as { __dotsBrowsers?: Map<string, Promise<Session>> };
const sessions: Map<string, Promise<Session>> = (g.__dotsBrowsers ??= new Map());

function profileDir(dotId: string) {
  const dir = path.join(DATA_DIR, "dots", dotId, "browser");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The last real page the dot was on. Kept on disk so closing the window (or restarting) doesn't lose its place.
const lastUrlFile = (dotId: string) => path.join(DATA_DIR, "dots", dotId, "last-url");
const isReal = (url: string) => /^https?:\/\//.test(url);

function lastUrl(dotId: string): string | null {
  try {
    const url = fs.readFileSync(lastUrlFile(dotId), "utf8").trim();
    return isReal(url) ? url : null;
  } catch {
    return null;
  }
}

function track(dotId: string, p: Page) {
  p.on("framenavigated", (frame) => {
    if (frame !== p.mainFrame()) return;
    emit({ type: "browser_url", dotId, url: frame.url() });
    if (isReal(frame.url())) fs.writeFile(lastUrlFile(dotId), frame.url(), () => {});
  });
}

// Prefer real installed browsers over Playwright's test Chromium:
// On Windows: msedge (present on all Win 10/11) -> chrome -> chromium
// On macOS / Linux: chrome -> chromium
export function getBrowserCandidateChannels(): (string | undefined)[] {
  if (process.platform === "win32") {
    return ["msedge", "chrome", undefined];
  }
  return ["chrome", undefined];
}

/**
 * Common helper to launch a non-persistent browser instance, trying installed system browsers first.
 */
export async function launchBrowser(options: Parameters<typeof chromium.launch>[0] = {}) {
  const isLinux = process.platform === "linux";
  const candidates = getBrowserCandidateChannels();
  let lastErr: unknown = null;
  for (const ch of candidates) {
    try {
      return await chromium.launch({
        ...options,
        chromiumSandbox: !isLinux,
        args: [
          ...(isLinux ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] : []),
          ...(options.args ?? []),
        ],
        channel: ch,
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

let preferredChannel: string | undefined = undefined;
let channelInitialized = false;
// Headless Chrome still says "HeadlessChrome" in its user agent, which sites treat as a bot. Use the normal one.
let chromeUA: string | null = null;

/**
 * A Chrome left over from an earlier server run (or an old visible window) keeps the profile locked, and a new
 * launch on a locked profile just hangs. The profile only ever belongs to this dot's browser, so close it.
 */
async function freeProfile(dir: string) {
  const lockFile = path.join(dir, "SingletonLock");
  const cookieFile = path.join(dir, "SingletonCookie");
  const socketFile = path.join(dir, "SingletonSocket");

  let pid: number | null = null;
  try {
    const target = fs.readlinkSync(lockFile);
    pid = Number(target.split("-").pop());
  } catch {
    // If not readable as a symlink, check if file exists
  }

  if (pid && pid !== process.pid) {
    const alive = () => {
      try {
        process.kill(pid!, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (alive()) {
      try { process.kill(pid, "SIGTERM"); } catch {}
      for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
      if (alive()) try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }

  for (const f of [lockFile, cookieFile, socketFile]) {
    try {
      if (fs.existsSync(/*turbopackIgnore: true*/ f)) fs.rmSync(/*turbopackIgnore: true*/ f, { force: true });
    } catch {}
  }
}

async function launch(dotId: string): Promise<Session> {
  await freeProfile(profileDir(dotId));

  const candidates = channelInitialized && preferredChannel !== undefined
    ? [preferredChannel, undefined]
    : getBrowserCandidateChannels();

  const isLinux = process.platform === "linux";
  const openWithChannel = (ch: string | undefined) =>
    chromium.launchPersistentContext(profileDir(dotId), {
      channel: ch,
      headless: true,
      timeout: 30_000,
      viewport: SCREEN,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // Keep Chrome's sandbox on Windows/macOS; on Linux disable sandbox to avoid unprivileged user namespace crashes
      chromiumSandbox: !isLinux,
      // No "Chrome is being controlled by automated software" flag, and no navigator.webdriver.
      ignoreDefaultArgs: ["--enable-automation", "--unsafely-disable-devtools-self-xss-warnings"],
      args: [
        ...(isLinux ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] : []),
        "--disable-blink-features=AutomationControlled",
        ...(chromeUA ? [`--user-agent=${chromeUA}`] : []),
      ],
    });

  let activeContext: BrowserContext | null = null;
  let lastErr: unknown = null;
  for (const ch of candidates) {
    try {
      activeContext = await openWithChannel(ch);
      preferredChannel = ch;
      channelInitialized = true;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!activeContext) {
    throw lastErr;
  }
  if (!chromeUA) {
    // First launch: learn this Chrome's version, then relaunch looking like the normal browser.
    const probe = activeContext.pages()[0] ?? (await activeContext.newPage());
    const ua = await probe.evaluate(() => navigator.userAgent);
    chromeUA = ua.replace("HeadlessChrome/", "Chrome/");
    if (ua !== chromeUA) {
      await activeContext.close();
      activeContext = await openWithChannel(preferredChannel);
    }
  }
  const finalContext = activeContext;
  finalContext.on("request", (r) => {
    import("../net/netlog").then(({ logRequest }) => {
      logRequest(r.url(), r.method(), undefined, { reason: "browser" });
    }).catch(() => {});
  });

  await finalContext.route("**/*", async (route) => {
    const { offlineMode, isLocalHost } = await import("../net/netlog");
    try {
      const u = new URL(route.request().url());
      if (offlineMode() && !isLocalHost(u.hostname)) {
        return route.abort("internetdisconnected");
      }
    } catch {}
    return route.continue();
  });

  for (const p of finalContext.pages()) track(dotId, p);
  finalContext.on("page", (p) => track(dotId, p));
  // Forget the session only if it's still this one.
  finalContext.on("close", () => {
    sessions.get(dotId)?.then((cur) => cur.context === finalContext && sessions.delete(dotId), () => {});
  });
  return { context: finalContext, lastShot: null, shotAt: 0, v: SESSION_V };
}

async function session(dotId: string): Promise<Session> {
  let s = sessions.get(dotId);
  const stale = s && (await s.catch(() => null))?.v !== SESSION_V;
  if (stale && sessions.get(dotId) === s) {
    sessions.delete(dotId);
    await (await s!.catch(() => null))?.context.close().catch(() => {});
    s = undefined;
  }
  s = sessions.get(dotId) ?? s;
  if (!s) {
    s = launch(dotId);
    sessions.set(dotId, s);
    s.catch(() => sessions.delete(dotId));
  }
  return s;
}

/** The dot's current tab. A fresh browser picks up where the dot left off unless `restore` is false. */
export async function page(dotId: string, restore = true): Promise<Page> {
  const { context } = await session(dotId);
  const pages = context.pages();
  const p = pages[pages.length - 1] ?? (await context.newPage());
  const resume = restore && !isReal(p.url()) && pages.length <= 1 ? lastUrl(dotId) : null;
  if (resume) await p.goto(resume, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
  return p;
}

export async function screenshot(dotId: string): Promise<Buffer> {
  const s = await session(dotId);
  const p = await page(dotId);
  const buf = await p.screenshot({ type: "png" });
  s.lastShot = buf;
  s.shotAt = Date.now();
  emit({ type: "screen", dotId, at: s.shotAt });
  return buf;
}

export async function lastScreenshot(dotId: string): Promise<Buffer | null> {
  const s = sessions.get(dotId);
  return s ? (await s).lastShot : null;
}

// Cache is short-lived: a new question about the same page must not get a stale answer.
const VISIT_TTL_MS = 2 * 60_000;
const visitedUrls = new Map<string, Map<string, { text: string; at: number }>>();

export async function openUrl(dotId: string, url: string, userQuery = ""): Promise<string> {
  const target = /^https?:\/\//i.test(url) ? url : `https://${url}`;

  const initialSafety = await validateUrlSafety(target);
  if (!initialSafety.safe) {
    return `Blocked: Access to restricted URL (${target}): ${initialSafety.reason}`;
  }

  let dotVisited = visitedUrls.get(dotId);
  if (!dotVisited) {
    dotVisited = new Map();
    visitedUrls.set(dotId, dotVisited);
  }

  const hit = dotVisited.get(target);
  if (hit && Date.now() - hit.at < VISIT_TTL_MS) {
    return `Already read ${target} in the last 2 minutes. Content:\n${hit.text}`;
  }

  const p = await page(dotId, false);
  await p.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });

  const finalSafety = await validateUrlSafety(p.url());
  if (!finalSafety.safe) {
    await p.goto("about:blank").catch(() => {});
    return `Blocked: Redirected to restricted URL (${p.url()}): ${finalSafety.reason}`;
  }

  await p.waitForTimeout(800);
  await screenshot(dotId);

  const text = await p.evaluate(() => document.body?.innerText ?? "");
  const cleanText = removeInjections(text.replace(/\n{3,}/g, "\n\n").trim());
  const title = await p.title();

  const { contextMode, clipChars } = await import("../context/mode");
  const mode = contextMode();

  if (mode !== "on") {
    const limit = clipChars(mode);
    const clipped = cleanText.slice(0, limit);
    dotVisited.set(target, { text: clipped, at: Date.now() });
    return `Opened ${p.url()} — "${title}". Page Content:\n${clipped}`;
  }

  const { chunkText } = await import("../context/chunker");
  const { saveChunks } = await import("../context/db");
  const { filterChunks } = await import("../context/filter");

  const taskId = `web_${Date.now()}`;
  const chunks = chunkText({ text: cleanText, source: title || target, taskId, dotId });
  if (chunks.length > 0) {
    saveChunks(chunks);
    let query = userQuery;
    if (!query) {
      try {
        const convId = repo.currentConversation(dotId);
        if (convId) {
          const msgs = repo.conversationMessages(convId, 6);
          const userMsg = msgs.slice().reverse().find((m) => m.role === "user");
          if (userMsg?.text) query = userMsg.text;
        }
      } catch {}
    }
    const filterRes = filterChunks(query, chunks, { maxEvidenceTokens: 2500 });
    const selected = filterRes.selectedChunks.length > 0 ? filterRes.selectedChunks : chunks.filter((c) => c.status !== "flagged").slice(0, 5);
    const evidenceText = selected.map((c) => c.text).join("\n\n");
    dotVisited.set(target, { text: evidenceText, at: Date.now() });
    return `Opened ${p.url()} — "${title}". Page Content:\n${evidenceText}`;
  }

  const truncatedText = cleanText.length > 3500 ? cleanText.slice(0, 3500) + "\n...[content truncated]" : cleanText;
  dotVisited.set(target, { text: truncatedText, at: Date.now() });
  return `Opened ${p.url()} — "${title}". Page Content:\n${truncatedText}`;
}

export async function readPage(dotId: string, userQuery = ""): Promise<string> {
  const p = await page(dotId);
  const text = await p.evaluate(() => document.body?.innerText ?? "");
  const cleanText = removeInjections(text.replace(/\n{3,}/g, "\n\n").trim());
  const title = await p.title();

  const { contextMode, clipChars } = await import("../context/mode");
  const mode = contextMode();

  if (mode !== "on") {
    const limit = clipChars(mode);
    const clipped = cleanText.slice(0, limit);
    return `URL: ${p.url()}\nTitle: ${title}\n\n${clipped}`;
  }

  const { chunkText } = await import("../context/chunker");
  const { saveChunks } = await import("../context/db");
  const { filterChunks } = await import("../context/filter");

  const taskId = `readpage_${Date.now()}`;
  const chunks = chunkText({ text: cleanText, source: title || p.url(), taskId, dotId });
  if (chunks.length > 0) {
    saveChunks(chunks);
    let query = userQuery;
    if (!query) {
      try {
        const convId = repo.currentConversation(dotId);
        if (convId) {
          const msgs = repo.conversationMessages(convId, 6);
          const userMsg = msgs.slice().reverse().find((m) => m.role === "user");
          if (userMsg?.text) query = userMsg.text;
        }
      } catch {}
    }
    const filterRes = filterChunks(query, chunks, { maxEvidenceTokens: 2500 });
    const selected = filterRes.selectedChunks.length > 0 ? filterRes.selectedChunks : chunks.filter((c) => c.status !== "flagged").slice(0, 5);
    const evidenceText = selected.map((c, i) => `--- Chunk ${i + 1} ---\n${c.text}`).join("\n\n");
    return `URL: ${p.url()}\nTitle: ${title}\n[Evidence Budget ~${filterRes.totalTokens}/2500 tokens (${selected.length}/${chunks.length} chunks)]:\n\n${evidenceText}`;
  }

  const truncatedText = cleanText.length > 3500 ? cleanText.slice(0, 3500) + "\n...[content truncated]" : cleanText;
  return `URL: ${p.url()}\nTitle: ${title}\n\n${truncatedText}`;
}

export async function currentPageInfo(dotId: string): Promise<string> {
  const p = await page(dotId);
  return `Current browser page:\nURL: ${p.url()}\nTitle: ${await p.title()}`;
}

export async function pageLinks(dotId: string): Promise<string> {
  const p = await page(dotId);
  const links = await p.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
      .map((a) => ({
        text: (a.innerText || a.getAttribute("aria-label") || a.title || "").replace(/\s+/g, " ").trim(),
        href: a.href,
      }))
      .filter((link) => link.href && /^https?:\/\//i.test(link.href))
      .slice(0, 60)
  );
  if (!links.length) return `No visible page links found on ${p.url()}.`;
  const unique = new Map<string, { text: string; href: string }>();
  for (const link of links) {
    if (!unique.has(link.href)) unique.set(link.href, link);
  }
  const lines = Array.from(unique.values())
    .slice(0, 40)
    .map((link, index) => `${index + 1}. ${link.text || "(untitled link)"} - ${link.href}`);
  return `Links visible on ${p.url()}:\n${lines.join("\n")}`;
}

const KEY_MAP: Record<string, string> = {
  ENTER: "Enter", RETURN: "Enter", ESC: "Escape", ESCAPE: "Escape", TAB: "Tab", SPACE: " ", BACKSPACE: "Backspace",
  DELETE: "Delete", UP: "ArrowUp", DOWN: "ArrowDown", LEFT: "ArrowLeft", RIGHT: "ArrowRight", ARROWUP: "ArrowUp",
  ARROWDOWN: "ArrowDown", ARROWLEFT: "ArrowLeft", ARROWRIGHT: "ArrowRight", CTRL: "Control", CONTROL: "Control",
  CMD: "Meta", META: "Meta", SUPER: "Meta", ALT: "Alt", OPTION: "Alt", SHIFT: "Shift", PAGEUP: "PageUp", PAGEDOWN: "PageDown",
  HOME: "Home", END: "End",
};
const key = (k: string) => KEY_MAP[k.toUpperCase()] ?? (k.length === 1 ? k : k[0].toUpperCase() + k.slice(1).toLowerCase());

export type ComputerAction =
  | { type: "click"; x: number; y: number; button?: string; keys?: string[] | null }
  | { type: "double_click"; x: number; y: number; keys?: string[] | null }
  | { type: "drag"; path: { x: number; y: number }[] }
  | { type: "keypress"; keys: string[] }
  | { type: "move"; x: number; y: number }
  | { type: "screenshot" }
  | { type: "scroll"; x: number; y: number; scroll_x: number; scroll_y: number }
  | { type: "type"; text: string }
  | { type: "wait" };

/** Execute one OpenAI computer-use action against the dot's browser. */
export async function doAction(dotId: string, action: ComputerAction): Promise<void> {
  const p = await page(dotId);
  switch (action.type) {
    case "click": {
      const button = action.button === "right" ? "right" : action.button === "wheel" ? "middle" : "left";
      if (action.button === "back") await p.goBack().catch(() => {});
      else if (action.button === "forward") await p.goForward().catch(() => {});
      else await p.mouse.click(action.x, action.y, { button });
      break;
    }
    case "double_click":
      await p.mouse.dblclick(action.x, action.y);
      break;
    case "drag": {
      const [first, ...rest] = action.path;
      if (!first) break;
      await p.mouse.move(first.x, first.y);
      await p.mouse.down();
      for (const pt of rest) await p.mouse.move(pt.x, pt.y, { steps: 4 });
      await p.mouse.up();
      break;
    }
    case "keypress":
      await p.keyboard.press(action.keys.map(key).join("+"));
      break;
    case "move":
      await p.mouse.move(action.x, action.y);
      break;
    case "scroll":
      await p.mouse.move(action.x, action.y);
      await p.mouse.wheel(action.scroll_x, action.scroll_y);
      break;
    case "type":
      await p.keyboard.type(action.text, { delay: 15 });
      break;
    case "wait":
      await p.waitForTimeout(1500);
      break;
    case "screenshot":
      break;
  }
  await p.waitForTimeout(action.type === "wait" ? 0 : 400);
}

/** Click by visible text: Playwright's own locators first (real mouse events), then an in-page search. */
export async function clickText(dotId: string, text: string): Promise<string> {
  const p = await page(dotId, false);
  const name = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const target = p.getByRole("button", { name }).or(p.getByRole("link", { name })).or(p.getByText(text, { exact: false }));
  let label = text;
  try {
    await target.first().click({ timeout: 4000 });
  } catch {
    const r = (await p.evaluate(clickScript(text))) as { ok: boolean; label?: string; error?: string };
    if (!r.ok) return r.error ?? "Couldn't click that.";
    label = r.label || text;
  }
  await p.waitForTimeout(700);
  await screenshot(dotId);
  return `Clicked "${label}". Now on ${p.url()} — "${await p.title()}". Read the page to see what changed.`;
}

/** Type into the field whose label, placeholder or name matches `field`. */
export async function typeText(dotId: string, field: string, value: string, submit: boolean): Promise<string> {
  const p = await page(dotId, false);
  const target = p.getByLabel(field, { exact: false }).or(p.getByPlaceholder(field, { exact: false }));
  try {
    await target.first().fill(value, { timeout: 4000 });
    if (submit) await target.first().press("Enter");
  } catch {
    const r = (await p.evaluate(typeScript(field, value, submit))) as { ok: boolean; error?: string };
    if (!r.ok) return r.error ?? "Couldn't find that field.";
  }
  await p.waitForTimeout(submit ? 1200 : 300);
  await screenshot(dotId);
  return submit ? `Typed into "${field}" and submitted. Now on ${p.url()}.` : `Typed into "${field}".`;
}

/**
 * Fill a login form on the current page with a stored credential. The secret is typed
 * straight into the page; the model only learns whether it worked.
 */
export async function fillLogin(dotId: string, username: string, password: string, site: string): Promise<string> {
  const p = await page(dotId);
  const refusal = loginRefusal(p.url(), site);
  if (refusal) return refusal;
  const userSel = 'input[type="email"], input[autocomplete="username"], input[name*="user" i], input[name*="email" i], input[id*="user" i], input[id*="email" i], input[type="text"]';
  const passSel = 'input[type="password"]';
  const user = p.locator(userSel).filter({ visible: true }).first();
  const pass = p.locator(passSel).filter({ visible: true }).first();
  let filled = 0;
  if (await user.count()) {
    await user.fill(username);
    filled++;
  }
  if (await pass.count()) {
    // The page may have moved on while the username was typed.
    const moved = loginRefusal(p.url(), site);
    if (moved) return moved;
    await pass.fill(password);
    filled++;
  }
  await screenshot(dotId);
  if (!filled) return "No visible login fields found on this page. Navigate to the sign-in form first.";
  const what = filled === 2 ? "username and password" : "the only login field visible (it may be a multi-step form; continue and call again)";
  return `Filled ${what} for ${username}. Submit the form to continue (the password itself is hidden from you).`;
}

/** Start the browser if needed and make sure it's showing something: its last page, or Google. */
export async function wake(dotId: string): Promise<void> {
  const p = await page(dotId);
  if (!isReal(p.url())) await p.goto("https://www.google.com", { waitUntil: "domcontentloaded" }).catch(() => {});
}

/** The user is done: refresh the still frame so the tab shows where they left it. */
export async function handBack(dotId: string): Promise<void> {
  if (sessions.has(dotId)) await screenshot(dotId).catch(() => {});
}

/**
 * Stream the dot's screen as JPEG frames (Chrome's screencast only sends a frame when something changes).
 * Follows the newest tab, so popups like "Sign in with Google" show up. Returns a function that stops it.
 */
export async function stream(dotId: string, onFrame: (jpeg: Buffer) => void): Promise<() => Promise<void>> {
  const { context } = await session(dotId);
  let cdp: CDPSession | null = null;
  let stopped = false;
  const attach = async () => {
    if (stopped) return;
    const p = await page(dotId, false);
    await cdp?.detach().catch(() => {});
    const s = (cdp = await context.newCDPSession(p));
    s.on("Page.screencastFrame", (f) => {
      onFrame(Buffer.from(f.data, "base64"));
      s.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
    });
    await p.bringToFront().catch(() => {});
    await s.send("Page.startScreencast", { format: "jpeg", quality: 80, maxWidth: SCREEN.width, maxHeight: SCREEN.height });
    emit({ type: "browser_url", dotId, url: p.url() });
    p.once("close", () => void attach().catch(() => {}));
  };
  const onPage = () => void attach().catch(() => {});
  context.on("page", onPage);
  await attach();
  return async () => {
    stopped = true;
    context.off("page", onPage);
    await cdp?.detach().catch(() => {});
  };
}

export type UserInput =
  | { t: "down" | "up"; x: number; y: number; button: "left" | "right" | "middle"; clicks: number }
  | { t: "move"; x: number; y: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "keydown" | "keyup"; key: string }
  | { t: "type" | "paste"; text: string }
  | { t: "nav"; url: string }
  | { t: "back" | "forward" | "reload" };

/** Apply one mouse / keyboard / navigation event from the user's live view. */
export async function input(dotId: string, e: UserInput): Promise<void> {
  const p = await page(dotId, false);
  switch (e.t) {
    case "move":
      return p.mouse.move(e.x, e.y);
    case "down":
    case "up":
      await p.mouse.move(e.x, e.y);
      return e.t === "down" ? p.mouse.down({ button: e.button, clickCount: e.clicks }) : p.mouse.up({ button: e.button, clickCount: e.clicks });
    case "wheel":
      await p.mouse.move(e.x, e.y);
      return p.mouse.wheel(e.dx, e.dy);
    case "keydown":
    case "keyup":
      // Keys Chrome doesn't know (dead keys, IME) are skipped rather than failing the whole stream of input.
      return (e.t === "keydown" ? p.keyboard.down(e.key) : p.keyboard.up(e.key)).catch(() => {});
    case "type":
      return p.keyboard.type(e.text).catch(() => p.keyboard.insertText(e.text));
    case "paste":
      return p.keyboard.insertText(e.text);
    case "nav": {
      const url = /^[a-z]+:\/\//i.test(e.url) ? e.url : /^[^\s]+\.[^\s]+$/.test(e.url) ? `https://${e.url}` : `https://www.google.com/search?q=${encodeURIComponent(e.url)}`;
      await p.goto(url, { waitUntil: "commit" }).catch(() => {});
      return;
    }
    case "back":
      await p.goBack({ waitUntil: "commit" }).catch(() => {});
      return;
    case "forward":
      await p.goForward({ waitUntil: "commit" }).catch(() => {});
      return;
    case "reload":
      await p.reload({ waitUntil: "commit" }).catch(() => {});
      return;
  }
}

export async function closeBrowser(dotId: string) {
  const s = sessions.get(dotId);
  if (s) await (await s).context.close().catch(() => {});
}

/** The dot was deleted: drop its browser profile (and the logins in it) along with its workspace. */
export async function deleteData(dotId: string) {
  await closeBrowser(dotId);
  sessions.delete(dotId);
  fs.rmSync(path.join(DATA_DIR, "dots", dotId), { recursive: true, force: true });
}
