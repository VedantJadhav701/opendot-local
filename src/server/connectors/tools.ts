import "server-only";
import type { ToolDef } from "../agent/tools";
import { loadConnections, type Connections } from "./config";
import { readEmail, searchEmail, sendEmail } from "./email";
import { eventsBetween, fetchCalendar, period } from "./calendar";
import { addComment, createIssue, getIssue, listRepos, readRepoFile, searchIssues } from "./github";

const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object" as const, properties, required, additionalProperties: false as const });
const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const s = (v: unknown) => String(v ?? "");

/** Credentials are read at call time, so disconnecting takes effect at once. */
function need<K extends keyof Connections>(kind: K): NonNullable<Connections[K]> {
  const value = loadConnections()[kind];
  if (!value) throw new Error(`${kind} is not connected. The user can connect it in Settings.`);
  return value as NonNullable<Connections[K]>;
}

const EMAIL: ToolDef[] = [
  {
    name: "email_search",
    label: "Checking email",
    description: "List emails in the user's inbox, newest first. Leave query empty for the latest ones.",
    parameters: obj({ query: str("Words to find in the sender, subject or text"), unread_only: { type: "boolean", description: "Only unread emails" } }, []),
    execute: (a) => searchEmail(need("email"), s(a.query).trim(), a.unread_only === true || a.unread_only === "true"),
  },
  {
    name: "email_read",
    label: "Reading email",
    description: "Read one email. Get its id from email_search.",
    parameters: obj({ id: num("The id shown by email_search") }),
    execute: (a) => readEmail(need("email"), Number(a.id)),
  },
  {
    name: "email_send",
    label: "Sending email",
    description: "Send an email from the user's address. The user is asked to approve it.",
    parameters: obj({ to: str("Recipient address(es), comma separated"), subject: str("Subject"), body: str("Plain text message"), reply_to_id: num("id of the email being replied to") }, ["to", "subject", "body"]),
    describe: (a) => `send an email to ${s(a.to)} with subject "${s(a.subject)}"`,
    defaultDecision: () => "ask",
    detail: (a) => `To: ${s(a.to)}\nSubject: ${s(a.subject)}\n\n${s(a.body).slice(0, 1500)}`,
    execute: (a) => sendEmail(need("email"), s(a.to), s(a.subject), s(a.body), Number(a.reply_to_id) || undefined),
  },
];

const CALENDAR: ToolDef[] = [
  {
    name: "calendar_events",
    label: "Checking the calendar",
    description: "List events from the user's calendar (read only). For today use days=1.",
    parameters: obj({ start: str("First day as YYYY-MM-DD. Leave empty for today."), days: num("How many days, 1 to 92. Default 7.") }, []),
    execute: async (a) => {
      const { from, to } = period(s(a.start), Number(a.days));
      return eventsBetween(await fetchCalendar(need("calendar").url), from, to);
    },
  },
];

const GITHUB: ToolDef[] = [
  {
    name: "github_repos",
    label: "Looking at GitHub",
    description: "List the user's GitHub repositories, most recently pushed first.",
    parameters: obj({}),
    execute: () => listRepos(need("github").token),
  },
  {
    name: "github_search",
    label: "Searching GitHub",
    description: "Search issues and pull requests. Examples: 'repo:owner/name is:open', 'author:@me is:open is:pr'.",
    parameters: obj({ query: str("GitHub search query") }),
    execute: (a) => searchIssues(need("github").token, s(a.query)),
  },
  {
    name: "github_issue",
    label: "Reading GitHub",
    description: "Read one issue or pull request with its comments.",
    parameters: obj({ repo: str("owner/name"), number: num("Issue or pull request number") }),
    execute: (a) => getIssue(need("github").token, s(a.repo), Number(a.number)),
  },
  {
    name: "github_file",
    label: "Reading GitHub",
    description: "Read a file or list a folder in a GitHub repository.",
    parameters: obj({ repo: str("owner/name"), path: str("File or folder path; empty for the top folder") }, ["repo"]),
    execute: (a) => readRepoFile(need("github").token, s(a.repo), s(a.path)),
  },
  {
    name: "github_create_issue",
    label: "Writing to GitHub",
    description: "Open a new issue. The user is asked to approve it.",
    parameters: obj({ repo: str("owner/name"), title: str("Title"), body: str("Description in Markdown") }),
    describe: (a) => `create a GitHub issue "${s(a.title)}" in ${s(a.repo)}`,
    defaultDecision: () => "ask",
    detail: (a) => `${s(a.repo)}\n${s(a.title)}\n\n${s(a.body).slice(0, 1500)}`,
    execute: (a) => createIssue(need("github").token, s(a.repo), s(a.title), s(a.body)),
  },
  {
    name: "github_comment",
    label: "Writing to GitHub",
    description: "Comment on an issue or pull request. The user is asked to approve it.",
    parameters: obj({ repo: str("owner/name"), number: num("Issue or pull request number"), body: str("Comment in Markdown") }),
    describe: (a) => `comment on GitHub ${s(a.repo)}#${s(a.number)}`,
    defaultDecision: () => "ask",
    detail: (a) => `${s(a.repo)}#${s(a.number)}\n\n${s(a.body).slice(0, 1500)}`,
    execute: (a) => addComment(need("github").token, s(a.repo), Number(a.number), s(a.body)),
  },
];

const ALL = [...EMAIL, ...CALENDAR, ...GITHUB];

/** Only the tools for accounts the user actually connected. */
export function connectorTools(): ToolDef[] {
  const c = loadConnections();
  // Small models give up on "email me" when they don't know the address, so name it.
  const email = c.email
    ? EMAIL.map((t) => (t.name === "email_send" ? { ...t, description: `${t.description} The user's own address is ${c.email!.address}; use it when they say "me" or "myself".` } : t))
    : [];
  return [...email, ...(c.calendar ? CALENDAR : []), ...(c.github ? GITHUB : [])];
}
export const findConnectorTool = (name: string) => ALL.find((t) => t.name === name);

/** Which connector tools a request is likely to need, so small models aren't offered all of them every time. */
export function connectorToolNames(request: string): string[] {
  const text = request.toLowerCase();
  const pick: ToolDef[] = [];
  if (/\b(e-?mails?|mails?|inbox|gmail|unread|reply)\b/.test(text)) pick.push(...EMAIL);
  if (/\b(calendar|meetings?|events?|appointments?|agenda|schedule)\b|\bam i (free|busy)\b/.test(text)) pick.push(...CALENDAR);
  if (/\b(github|repos?|repository|repositories|issues?|pull requests?|prs?)\b/.test(text)) pick.push(...GITHUB);
  return pick.map((t) => t.name);
}

/** Tools that bring the user's private data, and other people's text, into the conversation. */
export const PRIVATE_READS = new Set(["email_search", "email_read", "calendar_events", "github_repos", "github_search", "github_issue", "github_file"]);
/** Tools that could carry that data somewhere else. */
const OUTBOUND = new Set(["web_search", "search_web", "open_url", "open_page", "summarize_site", "download_file", "product_search", "product_details", "price_compare", "review_search", "click", "type_text"]);
export const canSendDataOut = (name: string) => OUTBOUND.has(name) || name.startsWith("mcp__");
