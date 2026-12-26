"use server";

import { loadConnections, setConnection, type EmailAccount } from "@/server/connectors/config";
import { verifyEmail } from "@/server/connectors/email";
import { fetchCalendar } from "@/server/connectors/calendar";
import { whoami } from "@/server/connectors/github";
import { withNetReason } from "@/server/net/netlog";

/** What the browser may know about a connection. Passwords, tokens and private links never leave the server. */
export type ConnectionStatus = { email: string | null; calendar: boolean; github: string | null };
type Result = { ok: true } | { ok: false; error: string };

export async function getConnectionStatus(): Promise<ConnectionStatus> {
  const c = loadConnections();
  return { email: c.email?.address ?? null, calendar: Boolean(c.calendar), github: c.github?.login ?? null };
}

/** Test first; only a working connection is saved. The test shows in the network ledger as "connect_account". */
async function attempt(fn: () => Promise<void>): Promise<Result> {
  try {
    await withNetReason("connect_account", undefined, fn);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function connectEmail(input: EmailAccount): Promise<Result> {
  return attempt(async () => {
    const account: EmailAccount = {
      address: input.address.trim(),
      password: input.password.replace(/\s+/g, ""), // Google shows app passwords in groups of four
      imapHost: input.imapHost.trim(),
      imapPort: Number(input.imapPort),
      smtpHost: input.smtpHost.trim(),
      smtpPort: Number(input.smtpPort),
    };
    if (!account.address || !account.password || !account.imapHost || !account.smtpHost || !account.imapPort || !account.smtpPort) throw new Error("Fill in every field.");
    await verifyEmail(account);
    setConnection("email", account);
  });
}

export async function connectCalendar(url: string): Promise<Result> {
  return attempt(async () => {
    await fetchCalendar(url);
    setConnection("calendar", { url: url.trim() });
  });
}

export async function connectGithub(token: string): Promise<Result> {
  return attempt(async () => {
    const login = await whoami(token.trim());
    setConnection("github", { token: token.trim(), login });
  });
}

export async function disconnectAccount(kind: "email" | "calendar" | "github"): Promise<void> {
  setConnection(kind, null);
}
