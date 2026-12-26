"use client";

import { useEffect, useState, useTransition } from "react";
import { connectCalendar, connectEmail, connectGithub, disconnectAccount, getConnectionStatus, type ConnectionStatus } from "@/app/connection-actions";

// Outlook.com is not listed: Microsoft no longer accepts app passwords for it.
const PROVIDERS = {
  gmail: { label: "Gmail", imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465, help: "https://myaccount.google.com/apppasswords" },
  yahoo: { label: "Yahoo Mail", imapHost: "imap.mail.yahoo.com", imapPort: 993, smtpHost: "smtp.mail.yahoo.com", smtpPort: 465, help: "https://help.yahoo.com/kb/SLN15241.html" },
  icloud: { label: "iCloud Mail", imapHost: "imap.mail.me.com", imapPort: 993, smtpHost: "smtp.mail.me.com", smtpPort: 587, help: "https://support.apple.com/102654" },
  fastmail: { label: "Fastmail", imapHost: "imap.fastmail.com", imapPort: 993, smtpHost: "smtp.fastmail.com", smtpPort: 465, help: "https://www.fastmail.help/hc/en-us/articles/360058752854" },
  other: { label: "Other (IMAP)", imapHost: "", imapPort: 993, smtpHost: "", smtpPort: 465, help: "" },
} as const;
type ProviderId = keyof typeof PROVIDERS;

type Kind = "email" | "calendar" | "github";

function Card({ title, connected, note, onDisconnect, children }: { title: string; connected: string | null; note: React.ReactNode; onDisconnect: () => void; children: React.ReactNode }) {
  return (
    <div className="surface space-y-3 p-4">
      <div className="flex items-center gap-3">
        <span className={`size-2 shrink-0 rounded-full ${connected ? "bg-success" : "bg-foreground/20"}`} />
        <span className="text-[14px] font-medium">{title}</span>
        {connected && <span className="min-w-0 flex-1 truncate text-body-sm text-foreground/50">{connected}</span>}
        {connected && (
          <button type="button" className="btn-quiet ml-auto h-7 px-2 text-[12px]" onClick={onDisconnect}>
            Disconnect
          </button>
        )}
      </div>
      {!connected && (
        <>
          <p className="text-caption text-foreground/55">{note}</p>
          {children}
        </>
      )}
    </div>
  );
}

const link = (href: string, text: string) => (
  <a className="underline" href={href} target="_blank" rel="noreferrer">
    {text}
  </a>
);

export default function ConnectionsSection() {
  const [status, setStatus] = useState<ConnectionStatus>({ email: null, calendar: false, github: null });
  const [error, setError] = useState<{ kind: Kind; message: string } | null>(null);
  const [busy, setBusy] = useState<Kind | null>(null);
  const [, start] = useTransition();
  const [provider, setProvider] = useState<ProviderId>("gmail");
  const [server, setServer] = useState<{ imapHost: string; imapPort: number; smtpHost: string; smtpPort: number }>(PROVIDERS.gmail);
  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [calendarUrl, setCalendarUrl] = useState("");
  const [token, setToken] = useState("");

  const load = () => getConnectionStatus().then(setStatus).catch(() => {});
  useEffect(() => {
    load();
  }, []);

  const run = (kind: Kind, action: () => Promise<{ ok: true } | { ok: false; error: string }>, done: () => void) => (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(kind);
    start(async () => {
      const res = await action().catch((err: unknown) => ({ ok: false as const, error: String(err) }));
      if (res.ok) done();
      else setError({ kind, message: res.error });
      await load();
      setBusy(null);
    });
  };
  const disconnect = (kind: Kind) => () => start(() => disconnectAccount(kind).then(load));
  const failed = (kind: Kind) => error?.kind === kind && <p className="text-caption text-destructive">{error.message}</p>;
  const submit = (kind: Kind) => (
    <button className="btn-primary h-8 px-3 text-[13px]" disabled={busy !== null}>
      {busy === kind ? "Checking…" : "Connect"}
    </button>
  );

  return (
    <div className="space-y-3">
      <Card
        title="Email"
        connected={status.email}
        onDisconnect={disconnect("email")}
        note={
          <>
            Sign in with an app password, not your normal password. {PROVIDERS[provider].help && link(PROVIDERS[provider].help, "Create one")}. Sending always asks you first.
          </>
        }
      >
        <form className="space-y-2" onSubmit={run("email", () => connectEmail({ address, password, ...server }), () => setPassword(""))}>
          <select
            className="field"
            aria-label="Email provider"
            value={provider}
            onChange={(e) => {
              const id = e.target.value as ProviderId;
              setProvider(id);
              setServer(PROVIDERS[id]);
            }}
          >
            {Object.entries(PROVIDERS).map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
          </select>
          <input className="field" type="email" aria-label="Email address" placeholder="you@example.com" value={address} onChange={(e) => setAddress(e.target.value)} />
          <input className="field" type="password" aria-label="App password" placeholder="App password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {provider === "other" && (
            <div className="grid grid-cols-[1fr_90px] gap-2">
              <input className="field" aria-label="IMAP server" placeholder="IMAP server" value={server.imapHost} onChange={(e) => setServer({ ...server, imapHost: e.target.value })} />
              <input className="field" type="number" aria-label="IMAP port" value={server.imapPort} onChange={(e) => setServer({ ...server, imapPort: Number(e.target.value) })} />
              <input className="field" aria-label="SMTP server" placeholder="SMTP server" value={server.smtpHost} onChange={(e) => setServer({ ...server, smtpHost: e.target.value })} />
              <input className="field" type="number" aria-label="SMTP port" value={server.smtpPort} onChange={(e) => setServer({ ...server, smtpPort: Number(e.target.value) })} />
            </div>
          )}
          {submit("email")}
          {failed("email")}
        </form>
      </Card>

      <Card
        title="Calendar (read only)"
        connected={status.calendar ? "Private calendar link saved" : null}
        onDisconnect={disconnect("calendar")}
        note={
          <>
            Paste your calendar&apos;s private ICS link. In Google Calendar: Settings, pick the calendar, then &ldquo;Secret address in iCal format&rdquo;. {link("https://support.google.com/calendar/answer/37648", "Help")}
          </>
        }
      >
        <form className="space-y-2" onSubmit={run("calendar", () => connectCalendar(calendarUrl), () => setCalendarUrl(""))}>
          <input className="field" type="password" aria-label="Calendar link" placeholder="https://…/basic.ics" value={calendarUrl} onChange={(e) => setCalendarUrl(e.target.value)} />
          {submit("calendar")}
          {failed("calendar")}
        </form>
      </Card>

      <Card
        title="GitHub"
        connected={status.github && `Signed in as ${status.github}`}
        onDisconnect={disconnect("github")}
        note={
          <>
            {link("https://github.com/settings/personal-access-tokens/new", "Create a fine-grained token")} for the repositories you choose, with Issues and Pull requests (read and write) and Contents (read). Writing always asks you first.
          </>
        }
      >
        <form className="space-y-2" onSubmit={run("github", () => connectGithub(token), () => setToken(""))}>
          <input className="field" type="password" aria-label="GitHub token" placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} />
          {submit("github")}
          {failed("github")}
        </form>
      </Card>
    </div>
  );
}
