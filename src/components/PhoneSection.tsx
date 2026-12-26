"use client";

import { useEffect, useState, useTransition } from "react";
import { forgetPhone, getPhoneView, makeAppCode, makePairingCode, turnPhoneAccess, type PhoneView } from "@/app/phone-actions";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default function PhoneSection() {
  const [view, setView] = useState<PhoneView | null>(null);
  const [address, setAddress] = useState("");
  // `devicesBefore` is kept with the code: two separate states can update at different times inside a transition.
  const [pairing, setPairing] = useState<{ link: string; svg: string; devicesBefore: number } | null>(null);
  const [appCode, setAppCode] = useState<{ link: string; svg: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const load = () =>
    getPhoneView()
      .then((v) => {
        setView(v);
        if (v.remote) return;
        setAddress((a) => (a && v.addresses.includes(a) ? a : (v.addresses[0] ?? "")));
        // The new phone has appeared: hide its code.
        setPairing((p) => (p && v.devices.length > p.devicesBefore ? null : p));
      })
      .catch(() => {});
  useEffect(() => {
    void load();
  }, []);

  // While a code is on screen, watch for the phone to appear.
  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [pairing]);

  const run = (fn: () => Promise<unknown>) =>
    start(async () => {
      setError(null);
      try {
        await fn();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      await load();
    });

  if (!view) return <div className="surface p-4 text-body-sm text-foreground/50">Loading…</div>;
  if (view.remote) return <div className="surface p-4 text-body-sm text-foreground/60">You are on a paired phone. Phones are added and removed on the laptop.</div>;

  return (
    <div className="space-y-4">
      <div className="surface flex items-center gap-3 p-4">
        <span className={`size-2 shrink-0 rounded-full ${view.running ? "bg-success" : "bg-foreground/20"}`} />
        <span className="flex-1 text-body-sm">
          {!view.enabled ? "Phone access is off." : view.running ? `On. Phones on your Wi-Fi can reach this computer at port ${view.port}.` : (view.error ?? "Starting…")}
        </span>
        <button
          type="button"
          className={view.enabled ? "btn-quiet h-8 px-3 text-[13px]" : "btn-primary h-8 px-3 text-[13px]"}
          disabled={pending}
          onClick={() => {
            setPairing(null);
            setAppCode(null);
            run(() => turnPhoneAccess(!view.enabled));
          }}
        >
          {view.enabled ? "Turn off" : "Turn on"}
        </button>
      </div>

      {view.enabled && (
        <div className="surface space-y-3 p-4">
          {!view.addresses.length ? (
            <p className="text-body-sm text-foreground/60">This computer is not on a network. Connect to your Wi-Fi first.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {view.addresses.length > 1 && (
                  <select className="field h-8 w-auto text-[13px]" value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Address">
                    {view.addresses.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="btn-primary h-8 px-3 text-[13px]"
                  disabled={pending || !address}
                  onClick={() =>
                    run(async () => {
                      setAppCode(null);
                      const devicesBefore = view.devices.length;
                      setPairing({ ...(await makePairingCode(address)), devicesBefore });
                    })
                  }
                >
                  Pair a phone
                </button>
                {view.app && (
                  <button
                    type="button"
                    className="btn-quiet h-8 px-3 text-[13px]"
                    disabled={pending || !address}
                    onClick={() =>
                      run(async () => {
                        setPairing(null);
                        setAppCode(await makeAppCode(address));
                      })
                    }
                  >
                    Get the Android app
                  </button>
                )}
              </div>
              {appCode && (
                <div className="flex flex-col gap-4 sm:flex-row">
                  <div className="size-48 shrink-0 rounded-lg bg-white p-2 [&_svg]:size-full" dangerouslySetInnerHTML={{ __html: appCode.svg }} />
                  <ol className="list-decimal space-y-1.5 pl-5 text-body-sm text-foreground/70">
                    <li>On your Android phone, on the same Wi-Fi, scan this code with the camera.</li>
                    <li>
                      The browser warns that the connection is not private: expected, the lock was made by this computer. Check the address starts with{" "}
                      <span className="font-mono text-[12px]">https://{address}</span>, continue, and download OpenDot.apk.
                    </li>
                    <li>Open the file. Android asks to allow installing apps from your browser: allow it, then install.</li>
                    <li>Open OpenDot on the phone, tap “Scan the code”, then choose “Pair a phone” here.</li>
                  </ol>
                </div>
              )}
              {pairing && (
                <div className="flex flex-col gap-4 sm:flex-row">
                  <div className="size-48 shrink-0 rounded-lg bg-white p-2 [&_svg]:size-full" dangerouslySetInnerHTML={{ __html: pairing.svg }} />
                  <ol className="list-decimal space-y-1.5 pl-5 text-body-sm text-foreground/70">
                    <li>Connect your phone to the same Wi-Fi as this computer.</li>
                    <li>
                      <b className="font-medium text-foreground/85">OpenDot app:</b> tap “Scan the code” in the app. No warning, it checks this computer&apos;s key itself.
                    </li>
                    <li>
                      <b className="font-medium text-foreground/85">Or in the browser:</b> scan the code with the phone&apos;s camera. It works once, for 10 minutes.{" "}
                      Your phone will warn that the connection is not private. That is expected: the lock was made by this computer, not by a company. Check the address starts with{" "}
                      <span className="font-mono text-[12px]">https://{address}</span>, then continue.
                    </li>
                    <li>On Windows, if asked, allow OpenDot on private networks.</li>
                  </ol>
                </div>
              )}
              {pairing && (
                <p className="text-caption text-foreground/50">
                  Can&apos;t scan? Type this link on the phone instead: <span className="font-mono text-[11px] break-all" data-pairing-link>{pairing.link}</span>
                </p>
              )}
              {view.fingerprint && <p className="font-mono text-[11px] break-all text-foreground/40">Certificate fingerprint (SHA-256): {view.fingerprint}</p>}
            </>
          )}
        </div>
      )}

      {view.devices.length > 0 && (
        <div className="surface divide-y divide-black/[0.06]">
          {view.devices.map((d) => (
            <div key={d.id} className="flex items-center gap-3 p-4">
              <span className="flex-1 text-body-sm">
                {d.name}
                <span className="ml-2 text-caption text-foreground/45">
                  added {when(d.createdAt)} · last used {when(d.lastSeen)}
                </span>
              </span>
              <button type="button" className="btn-quiet h-7 px-2 text-[12px]" disabled={pending} onClick={() => run(() => forgetPhone(d.id))}>
                Remove
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <p className="text-body-sm text-destructive">{error}</p>}
    </div>
  );
}
