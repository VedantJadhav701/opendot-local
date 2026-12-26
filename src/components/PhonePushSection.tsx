"use client";

import { useEffect, useState, useTransition } from "react";
import { getPushPanel, testPush, updatePush, type PushPanel } from "@/app/push-actions";

function Toggle({ label, hint, on, disabled, onChange }: { label: string; hint: string; on: boolean; disabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <input type="checkbox" className="mt-1" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="text-body-sm">
        {label}
        <span className="block text-caption text-foreground/50">{hint}</span>
      </span>
    </label>
  );
}

export default function PhonePushSection() {
  const [p, setP] = useState<PushPanel | null>(null);
  const [remote, setRemote] = useState(false);
  const [server, setServer] = useState("");
  const [token, setToken] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    getPushPanel()
      .then((v) => {
        setP(v);
        setServer(v.server);
      })
      .catch(() => setRemote(true));
  }, []);

  const change = (input: Parameters<typeof updatePush>[0]) =>
    start(async () => {
      setMessage(null);
      try {
        const v = await updatePush(input);
        setP(v);
        setServer(v.server);
        if (input.token !== undefined) setToken("");
      } catch (err) {
        setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
      }
    });

  if (remote) return null;
  if (!p) return <div className="surface p-4 text-body-sm text-foreground/50">Loading…</div>;

  return (
    <div className="surface space-y-4 p-4">
      <div className="flex items-center gap-3">
        <span className={`size-2 shrink-0 rounded-full ${p.enabled ? (p.lastError ? "bg-warning" : "bg-success") : "bg-foreground/20"}`} />
        <span className="flex-1 text-[14px] font-medium">Notifications on your phone</span>
        <button type="button" className={p.enabled ? "btn-quiet h-8 px-3 text-[13px]" : "btn-primary h-8 px-3 text-[13px]"} disabled={pending} onClick={() => change({ enabled: !p.enabled })}>
          {p.enabled ? "Turn off" : "Turn on"}
        </button>
      </div>
      <p className="text-caption text-foreground/55">
        Your phone buzzes when a dot needs your approval, even when it is locked or away from your Wi-Fi. This uses{" "}
        <a className="underline" href="https://ntfy.sh" target="_blank" rel="noreferrer">
          ntfy
        </a>
        , a free open-source notification app. The notification passes through the ntfy server you choose below, so by default it only says which dot needs you, not what for.
      </p>

      {p.enabled && (
        <>
          <div className="flex flex-col gap-4 sm:flex-row">
            <div className="size-40 shrink-0 rounded-lg bg-white p-2 [&_svg]:size-full" dangerouslySetInnerHTML={{ __html: p.subscribeQr }} />
            <ol className="list-decimal space-y-1.5 pl-5 text-body-sm text-foreground/70">
              <li>Install the ntfy app on your phone (App Store or Google Play).</li>
              <li>
                In ntfy, tap <b>+</b> and subscribe to this topic:
                <span className="mt-1 block font-mono text-[12px] break-all text-foreground">{p.topic}</span>
                {p.server !== "https://ntfy.sh" && <span className="block text-caption">Choose “Use another server” and enter {p.server}.</span>}
              </li>
              <li>Or scan the code to open the topic on your phone.</li>
              <li>Press “Send a test” below.</li>
            </ol>
          </div>
          <p className="text-caption text-foreground/50">The topic works like a password: anyone who knows it can read these notifications. Make a new one if it got out.</p>

          <div className="space-y-3 border-t border-black/[0.06] pt-4">
            <Toggle label="Also when a dot finishes a task" hint="Approvals always notify." on={p.finished} disabled={pending} onChange={(v) => change({ finished: v })} />
            <Toggle
              label="Include the message"
              hint="Shows what the dot wants to do or said. The text then passes through the ntfy server."
              on={p.details}
              disabled={pending}
              onChange={(v) => change({ details: v })}
            />
          </div>

          <details className="border-t border-black/[0.06] pt-4">
            <summary className="cursor-pointer text-body-sm text-foreground/70">Use your own ntfy server</summary>
            <div className="mt-3 space-y-2">
              <input className="field h-9 text-[13px]" value={server} onChange={(e) => setServer(e.target.value)} placeholder="https://ntfy.sh" aria-label="ntfy server" />
              <input
                className="field h-9 text-[13px]"
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={p.hasToken ? "Access token saved. Type a new one to replace it." : "Access token (only if your server needs one)"}
                aria-label="Access token"
              />
              <div className="flex gap-2">
                <button type="button" className="btn-secondary h-8 px-3 text-[13px]" disabled={pending} onClick={() => change({ server, ...(token ? { token } : {}) })}>
                  Save server
                </button>
                {p.hasToken && (
                  <button type="button" className="btn-quiet h-8 px-3 text-[13px]" disabled={pending} onClick={() => change({ token: null })}>
                    Remove token
                  </button>
                )}
              </div>
            </div>
          </details>

          <div className="flex flex-wrap items-center gap-2 border-t border-black/[0.06] pt-4">
            <button
              type="button"
              className="btn-primary h-8 px-3 text-[13px]"
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await testPush();
                  setMessage(r.ok ? { ok: true, text: "Sent. Check your phone." } : { ok: false, text: r.error });
                })
              }
            >
              Send a test
            </button>
            <button type="button" className="btn-quiet h-8 px-3 text-[13px]" disabled={pending} onClick={() => change({ newTopic: true })}>
              Make a new topic
            </button>
            {p.lastSent && !message && <span className="text-caption text-foreground/45">Last sent {new Date(p.lastSent).toLocaleString()}</span>}
          </div>
          {p.lastError && !message && <p className="text-body-sm text-destructive">Last notification failed: {p.lastError}</p>}
        </>
      )}
      {message && <p className={`text-body-sm ${message.ok ? "text-success" : "text-destructive"}`}>{message.text}</p>}
    </div>
  );
}
