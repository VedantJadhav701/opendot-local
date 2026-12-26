import "server-only";
import ical, { type VEvent } from "node-ical";
import { fetchSafe } from "../agent/url-safety";
import { withHiddenPath } from "../net/netlog";

const MAX_BYTES = 10_000_000;
const MAX_EVENTS = 40;
const DAY = 86_400_000;

/** A private ICS address is a password: keep it out of errors and the privacy ledger. */
export async function fetchCalendar(url: string): Promise<string> {
  const target = url.trim().replace(/^webcal:/i, "https:");
  if (!/^https:\/\//i.test(target)) throw new Error("The calendar address must start with https:// or webcal://.");
  const res = await withHiddenPath(() => fetchSafe(target, { signal: AbortSignal.timeout(20_000) }));
  if (!res.ok) throw new Error(`The calendar server answered ${res.status}. Check that the private address is still valid.`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error("That calendar is too large (over 10 MB).");
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error("That address did not return a calendar (ICS) file.");
  return text;
}

const plain = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" && "val" in v ? String((v as { val: unknown }).val) : "");

export function eventInstances(ics: string, from: Date, to: Date): { at: number; key: string; line: string }[] {
  const rows: { at: number; key: string; line: string }[] = [];
  const day = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
  const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  for (const item of Object.values(ical.sync.parseICS(ics))) {
    if (!item || item.type !== "VEVENT") continue;
    let instances;
    try {
      instances = ical.expandRecurringEvent(item as VEvent, { from, to, expandOngoing: true });
    } catch {
      continue; // one broken recurrence rule must not hide the rest of the calendar
    }
    for (const e of instances) {
      const source = e.event as VEvent;
      if (plain(source.status).toUpperCase() === "CANCELLED") continue;
      const when = e.isFullDay ? `${day(e.start)} (all day)` : `${day(e.start)} ${time(e.start)}–${time(e.end)}`;
      const where = plain(source.location);
      const at = e.start.getTime();
      rows.push({ at, key: `${source.uid}@${at}`, line: `${when} | ${plain(e.summary) || "(no title)"}${where ? ` | ${where}` : ""}` });
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}

export function eventsBetween(ics: string, from: Date, to: Date): string {
  const rows = eventInstances(ics, from, to);
  if (!rows.length) return "No events in that period.";
  const shown = rows.slice(0, MAX_EVENTS).map((r) => r.line).join("\n");
  return rows.length > MAX_EVENTS ? `${shown}\n…and ${rows.length - MAX_EVENTS} more. Ask for a shorter period.` : shown;
}

/** `start` is YYYY-MM-DD in local time; anything else means today. */
export function period(start: string, days: number): { from: Date; to: Date } {
  const m = start.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const now = new Date();
  const from = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const span = Math.min(Math.max(Math.round(days) || 7, 1), 92);
  return { from, to: new Date(from.getTime() + span * DAY - 1) };
}
