import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
  process.env.DOTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "odl-conn-"));
  const { eventsBetween, period, fetchCalendar } = await import("./calendar");
  const { repoPath, searchIssues, readRepoFile } = await import("./github");
  const { parseRecipients } = await import("./email");
  const { setConnection, loadConnections } = await import("./config");
  const { connectorTools, connectorToolNames, canSendDataOut } = await import("./tools");
  const { getSetting } = await import("../db");

  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0",
    "BEGIN:VEVENT", "UID:1", "DTSTAMP:20260101T000000Z", "DTSTART:20260105T090000Z", "DTEND:20260105T093000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20260112T090000Z", "SUMMARY:Standup", "END:VEVENT",
    "BEGIN:VEVENT", "UID:2", "DTSTAMP:20260101T000000Z", "DTSTART:20260107T120000Z", "DTEND:20260107T130000Z", "SUMMARY:Lunch", "STATUS:CANCELLED", "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const events = eventsBetween(ics, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-20T00:00:00Z"));
  assert.equal(events.match(/Standup/g)?.length, 2, `weekly event with one exception: ${events}`);
  assert.ok(!events.includes("Lunch"), "cancelled events are hidden");
  assert.equal(eventsBetween(ics, new Date("2025-01-01"), new Date("2025-02-01")), "No events in that period.");
  assert.equal(period("2026-01-05", 1).to.getDate(), 5);
  await assert.rejects(fetchCalendar("http://example.com/a.ics"), /https/);
  await assert.rejects(fetchCalendar("https://127.0.0.1/a.ics"), /Security error/);
  console.log("PASS: calendar");

  assert.deepEqual(parseRecipients("a@b.co, c@d.org"), ["a@b.co", "c@d.org"]);
  for (const bad of ["", "Sam", "a@b.co\r\nBcc: x@y.z"]) assert.throws(() => parseRecipients(bad));
  console.log("PASS: recipients");

  assert.equal(repoPath("me/app.js"), "/repos/me/app.js");
  for (const bad of ["me", "../etc", "me/..", "me/app/extra", "me/app?x=1"]) assert.throws(() => repoPath(bad), undefined, bad);
  await assert.rejects(readRepoFile("t", "me/app", "../secret"), /\.\./);
  const realFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: string) => {
    seen.push(url);
    return new Response(JSON.stringify({ items: [{ number: 7, title: "Crash", state: "open", html_url: "https://github.com/me/app/issues/7" }] }));
  }) as typeof fetch;
  assert.match(await searchIssues("t", "repo:me/app is:issue"), /me\/app#7 \[open\] Crash/);
  assert.equal(seen.length, 1);
  await searchIssues("t", "repo:me/app");
  assert.equal(seen.length, 3, "a query without a type searches issues and pull requests");
  globalThis.fetch = realFetch;
  console.log("PASS: github");

  assert.equal(connectorTools().length, 0, "nothing offered before connecting");
  setConnection("github", { token: "ghp_secret", login: "me" });
  assert.ok(!getSetting("connections")!.includes("ghp_secret"), "stored sealed");
  assert.equal(loadConnections().github?.login, "me");
  assert.ok(connectorTools().every((t) => t.name.startsWith("github_")));
  for (const t of connectorTools().filter((t) => /create|comment/.test(t.name))) {
    assert.equal(await t.defaultDecision!({} as never, {}), "ask", `${t.name} must ask`);
    assert.ok(t.describe, `${t.name} must be checked against rules`);
  }
  setConnection("github", null);
  assert.equal(getSetting("connections") ?? null, null);
  assert.ok(connectorToolNames("any unread mail?").includes("email_read"));
  assert.ok(connectorToolNames("what meetings do I have").includes("calendar_events"));
  assert.ok(connectorToolNames("open issues in my repo").includes("github_search"));
  assert.equal(connectorToolNames("write a poem").length, 0);
  assert.ok(canSendDataOut("open_url") && canSendDataOut("mcp__x__y") && !canSendDataOut("email_read"));
  console.log("PASS: config and tools");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
