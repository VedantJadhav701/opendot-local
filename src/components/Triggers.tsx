"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { CalendarClock, GitPullRequest, Mail, Plus } from "lucide-react";
import * as actions from "@/app/actions";
import { getConnectionStatus, type ConnectionStatus } from "@/app/connection-actions";
import { useStore } from "@/lib/store";
import { Empty, RemoveButton } from "./SettingsKit";
import type { Dot, TriggerSource } from "@/lib/types";

const SOURCES = {
  email: { label: "New email", icon: Mail },
  github: { label: "New GitHub issue or PR", icon: GitPullRequest },
  calendar: { label: "Calendar event coming up", icon: CalendarClock },
} as const;

const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

/** Setup page: this dot's triggers, and a form to add one. */
export function DotTriggers({ dot }: { dot: Dot }) {
  const all = useStore((s) => s.triggers);
  const triggers = useMemo(() => all.filter((t) => t.dotId === dot.id), [all, dot.id]);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <div className="space-y-3">
      {triggers.length > 0 ? (
        <div className="surface divide-y divide-black/[0.06]">
          {triggers.map((t) => {
            const Icon = SOURCES[t.toolkit as TriggerSource]?.icon ?? CalendarClock;
            return (
              <div key={t.id} className="flex items-start gap-3 py-3 pr-2 pl-4">
                <Icon className={`mt-0.5 size-4 shrink-0 ${t.enabled ? "text-foreground/60" : "text-foreground/25"}`} strokeWidth={1.75} />
                <div className="min-w-0 flex-1">
                  <div className="text-[14px]">{t.name}</div>
                  <div className="mt-0.5 line-clamp-2 text-body-sm text-foreground/55">{t.instruction}</div>
                  <div className={`mt-1 font-mono text-[10px] tracking-wider uppercase ${t.lastError ? "text-destructive" : "text-foreground/40"}`}>
                    {t.lastError ?? (t.enabled ? (t.lastFiredAt ? `Last fired ${when(t.lastFiredAt)}` : "Waiting for the first event") : "Paused")}
                  </div>
                </div>
                <button className="btn-quiet" disabled={pending} onClick={() => start(async () => setError(await actions.toggleTrigger(t.id, !t.enabled)))}>
                  {t.enabled ? "Pause" : "Resume"}
                </button>
                <RemoveButton label="Delete trigger" onClick={() => start(() => actions.deleteTrigger(t.id))} />
              </div>
            );
          })}
        </div>
      ) : (
        !adding && <Empty>No triggers yet. A trigger wakes {dot.name} when something happens, like a new email from your bank.</Empty>
      )}
      {error && <p className="text-caption text-destructive">{error}</p>}
      {adding ? (
        <AddTrigger dot={dot} onDone={() => setAdding(false)} />
      ) : (
        <button className="btn-secondary" onClick={() => setAdding(true)}>
          <Plus className="size-3.5" strokeWidth={2} /> Add trigger
        </button>
      )}
    </div>
  );
}

function AddTrigger({ dot, onDone }: { dot: Dot; onDone: () => void }) {
  const [connected, setConnected] = useState<ConnectionStatus | null>(null);
  const [source, setSource] = useState<TriggerSource | null>(null);
  const [from, setFrom] = useState("");
  const [subject, setSubject] = useState("");
  const [repo, setRepo] = useState("");
  const [minutes, setMinutes] = useState("15");
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    getConnectionStatus().then(setConnected).catch(() => {});
  }, []);

  if (connected && !connected.email && !connected.github && !connected.calendar)
    return (
      <Empty>
        Connect your email, calendar or GitHub in{" "}
        <a href="/settings#connectors" className="underline underline-offset-2 hover:text-foreground">
          Settings
        </a>{" "}
        first.
      </Empty>
    );

  return (
    <form
      className="surface space-y-3 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!source) return;
        start(async () => {
          const err = await actions.addTrigger(dot.id, source, { from, subject, repo, minutes }, instruction);
          setError(err);
          if (!err) onDone();
        });
      }}
    >
      <span className="eyebrow block">1 · When</span>
      <div className="flex flex-wrap gap-2">
        {(Object.keys(SOURCES) as TriggerSource[]).map((id) => {
          const { label, icon: Icon } = SOURCES[id];
          const ready = Boolean(connected?.[id]);
          return (
            <button
              key={id}
              type="button"
              disabled={!ready}
              title={ready ? undefined : "Connect this in Settings first"}
              onClick={() => setSource(id)}
              className={`flex h-9 items-center gap-2 rounded-md border px-3 text-[13px] transition-colors disabled:opacity-40 ${source === id ? "border-foreground bg-foreground text-card" : "border-black/10 bg-card hover:border-black/25"}`}
            >
              <Icon className="size-4" strokeWidth={1.75} /> {label}
            </button>
          );
        })}
      </div>

      {source === "email" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input className="field" aria-label="From" placeholder="From (optional)" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input className="field" aria-label="Subject contains" placeholder="Subject contains (optional)" value={subject} onChange={(e) => setSubject(e.target.value)} />
        </div>
      )}
      {source === "github" && <input className="field" aria-label="Repository" placeholder="owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} />}
      {source === "calendar" && (
        <label className="flex items-center gap-2 text-[13px]">
          <input className="field w-24" type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          minutes before it starts
        </label>
      )}

      {source && (
        <label className="block">
          <span className="eyebrow mb-1.5 block">2 · Then {dot.name} should</span>
          <textarea
            className="field h-auto min-h-20 resize-y py-2 leading-normal"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="e.g. If it's a bill, tell me the amount and due date."
          />
        </label>
      )}
      <div className="flex items-center gap-2">
        <span className="text-caption text-foreground/45">Checked every minute while the app is running.</span>
        <button type="button" className="btn-quiet ml-auto" onClick={onDone}>
          Cancel
        </button>
        <button className="btn-primary h-8 px-3 text-[13px]" disabled={pending || !source || !instruction.trim()}>
          {pending ? "Checking…" : "Add trigger"}
        </button>
      </div>
      {error && <p className="text-caption text-destructive">{error}</p>}
    </form>
  );
}
