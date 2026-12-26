import "server-only";
import * as repo from "./repo";
import { runTrigger } from "./agent/runtime";
import { loadConnections } from "./connectors/config";
import { newEmails } from "./connectors/email";
import { newIssues, repoPath } from "./connectors/github";
import { eventInstances, fetchCalendar } from "./connectors/calendar";
import { removeInjections } from "./context/chunker";
import { offlineMode, withNetReason } from "./net/netlog";
import type { AppTrigger, TriggerSource } from "@/lib/types";

// Triggers: a dot runs an instruction when something happens (new email, new GitHub issue, a meeting coming up).
// This computer checks the accounts the user connected; nothing is registered with any outside service.

const EVERY_MS = 60_000;

type Check = { cursor: string; events: unknown[] };

function account<K extends "email" | "calendar" | "github">(kind: K) {
  const value = loadConnections()[kind];
  if (!value) throw new Error(`Connect ${kind} in Settings first.`);
  return value as NonNullable<ReturnType<typeof loadConnections>[K]>;
}

const text = (v: unknown) => String(v ?? "").trim();
const clean = (v: string) => removeInjections(v);

/** Validate the settings of a new trigger and name it. */
export function describeTrigger(source: TriggerSource, input: Record<string, unknown>): { slug: string; name: string; config: Record<string, unknown> } {
  if (source === "email") {
    const config = { from: text(input.from), subject: text(input.subject) };
    const filter = [config.from && `from ${config.from}`, config.subject && `about "${config.subject}"`].filter(Boolean).join(" ");
    return { slug: "email_new", name: `New email${filter ? ` ${filter}` : ""}`, config };
  }
  if (source === "github") {
    const repoName = text(input.repo);
    repoPath(repoName);
    return { slug: "github_new", name: `New issue or pull request in ${repoName}`, config: { repo: repoName } };
  }
  if (source === "calendar") {
    const minutes = Math.min(Math.max(Math.round(Number(input.minutes)) || 15, 1), 1440);
    return { slug: "calendar_soon", name: `${minutes} minutes before a calendar event`, config: { minutes } };
  }
  throw new Error(`Unknown trigger source "${source}".`);
}

/** What happened since `cursor`. A null cursor only records the starting point, so old items never fire. */
async function check(source: string, config: Record<string, unknown>, cursor: string | null): Promise<Check> {
  if (source === "email") {
    const res = await newEmails(account("email"), cursor === null ? null : Number(cursor), text(config.from), text(config.subject));
    return { cursor: String(res.lastUid), events: res.items.map((m) => ({ ...m, from: clean(m.from), subject: clean(m.subject) })) };
  }
  if (source === "github") {
    const res = await newIssues(account("github").token, text(config.repo), cursor === null ? null : Number(cursor));
    return { cursor: String(res.lastNumber), events: res.items.map((i) => ({ ...i, title: clean(i.title) })) };
  }
  if (source === "calendar") {
    const now = new Date();
    const until = new Date(now.getTime() + Number(config.minutes) * 60_000);
    const soon = eventInstances(await fetchCalendar(account("calendar").url), now, until).filter((e) => e.at >= now.getTime() && e.at <= until.getTime());
    const done = new Set<string>(cursor ? (JSON.parse(cursor) as string[]) : []);
    const fresh = soon.filter((e) => !done.has(e.key));
    // Keep only keys still inside the window, so the list can't grow forever.
    return { cursor: JSON.stringify(soon.map((e) => e.key)), events: fresh.map((e) => clean(e.line)) };
  }
  throw new Error(`Unknown trigger source "${source}".`);
}

export async function addTrigger(dotId: string, source: TriggerSource, input: Record<string, unknown>, instruction: string): Promise<AppTrigger> {
  const { slug, name, config } = describeTrigger(source, input);
  // Checking once now proves the account works. Calendar events already in the window should still fire.
  const start = await check(source, config, null);
  return repo.addTrigger({ dotId, slug, toolkit: source, name, config, instruction, cursor: source === "calendar" ? "[]" : start.cursor });
}

export async function setTriggerEnabled(triggerId: string, enabled: boolean): Promise<void> {
  const t = repo.getTrigger(triggerId);
  if (!t) return;
  // Resuming starts from now instead of replaying everything that arrived while paused.
  if (enabled) repo.setTriggerCursor(triggerId, t.toolkit === "calendar" ? "[]" : (await check(t.toolkit, t.config, null)).cursor);
  repo.updateTrigger(triggerId, { enabled, lastError: null });
}

export function removeTrigger(triggerId: string): void {
  repo.deleteTrigger(triggerId);
}

export function removeTriggersFor(dotId: string): void {
  for (const t of repo.listTriggers(dotId)) repo.deleteTrigger(t.id);
}

const g = globalThis as unknown as { __dotsTriggerTimer?: NodeJS.Timeout; __dotsTriggerBusy?: boolean };

export async function pollTriggers(fire: typeof runTrigger = runTrigger): Promise<void> {
  if (g.__dotsTriggerBusy || offlineMode()) return;
  g.__dotsTriggerBusy = true;
  try {
    for (const t of repo.listTriggers()) {
      // A paused dot keeps its place, so it sees these events when it resumes.
      if (!t.enabled || repo.getDot(t.dotId)?.status === "paused") continue;
      try {
        const res = await withNetReason("trigger", t.dotId, () => check(t.toolkit, t.config, repo.getTriggerCursor(t.id)));
        // The trigger may have been deleted or paused while we were waiting.
        if (!repo.getTrigger(t.id)?.enabled) continue;
        repo.setTriggerCursor(t.id, res.cursor);
        if (res.events.length) {
          repo.updateTrigger(t.id, { lastFiredAt: Date.now(), lastError: null });
          fire(t, { new: res.events });
        } else if (t.lastError) repo.updateTrigger(t.id, { lastError: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== t.lastError) repo.updateTrigger(t.id, { lastError: message });
      }
    }
  } finally {
    g.__dotsTriggerBusy = false;
  }
}

export function startTriggers(): void {
  if (g.__dotsTriggerTimer) return;
  g.__dotsTriggerTimer = setInterval(() => void pollTriggers().catch((err) => console.warn("[dots] triggers:", err)), EVERY_MS);
  g.__dotsTriggerTimer.unref();
}
