"use client";

import { useEffect, useState, useSyncExternalStore, useTransition } from "react";
import { Bell, Cpu, KeyRound, Lock, RefreshCw } from "lucide-react";
import { deletePassword, getModelManagerState, installBrowserEngine, resetSetupDone, savePassword, setDefaultModel, startDockerDesktop } from "@/app/actions";
import { useStore } from "@/lib/store";
import { Empty, PageHeader, RemoveButton, RuleEditor, Section } from "./SettingsKit";
import ModelPicker from "./ModelPicker";
import ModelSetup from "./ModelSetup";
import PrivacyView from "./PrivacyView";
import McpSection from "./McpSection";
import ConnectionsSection from "./ConnectionsSection";
import PhoneSection from "./PhoneSection";
import PhonePushSection from "./PhonePushSection";

const noop = () => () => {};
const notificationPermission = () => ("Notification" in window ? Notification.permission : "unsupported");

export default function SettingsView() {
  const passwords = useStore((s) => s.passwords);
  const computer = useStore((s) => s.computer);
  const permission = useSyncExternalStore(noop, notificationPermission, () => "default");
  const [, force] = useState(0);
  const [form, setForm] = useState({ site: "", username: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="rails mx-auto min-h-full max-w-[1080px] px-4 sm:px-8 pb-16">
        <PageHeader eyebrow="Settings" title="Settings" description="Local AI engine, local computer sandbox, security, passwords, and dot rules." />

        <Section eyebrow="Engine" title="Local AI & Models" description="OpenDot-local runs fully on your machine using Ollama. No paid cloud inference required.">
          <OllamaCard />
          <ModelManagerCard />
          <div className="surface mb-3 flex items-center justify-between gap-3 p-4">
            <div className="flex-1">
              <div className="text-[14px] font-medium">Default Model</div>
              <div className="text-body-sm text-foreground/55">Used by every dot that doesn&apos;t pick its own model.</div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-secondary h-8 px-3 text-[13px]"
                onClick={() => start(() => resetSetupDone())}
                disabled={pending}
              >
                Run setup again
              </button>
              <ModelPicker allowDefault={false} value={computer.model || null} onChange={(m) => start(() => setDefaultModel(m))} />
            </div>
          </div>
          <dl className="surface divide-y divide-black/[0.06]">
            {[
              ["Local LLM Provider", "Ollama (http://127.0.0.1:11434)", true],
              ["Local Available Models", computer.models.length ? `${computer.models.length} models detected` : "Searching Ollama…", computer.models.length > 0],
              ["Computer Automation", computer.docker ? `Docker Container (${computer.image})` : "Local Cross-Platform Shell (PowerShell/zsh)", true],
              ["Browser Engine", "Playwright Local Chromium", true],
              ["Local Storage", "SQLite Database", true],
            ].map(([k, v, ok]) => (
              <div key={String(k)} className="flex items-center gap-4 px-4 py-2.5">
                <dt className="eyebrow w-48 shrink-0">{k}</dt>
                <dd className={`flex-1 text-body-sm ${ok ? "" : "text-warning"}`}>{v}</dd>
              </div>
            ))}
          </dl>
        </Section>

        <Section eyebrow="Cloud Boost" title="Optional Cloud Provider" description="Optionally paste an API key for NVIDIA API Catalog or OpenAI-compatible endpoints. Stored encrypted in OS Vault. Local Ollama remains default.">
          <CloudBoostCard />
        </Section>

        <Section eyebrow="Privacy" title="Privacy & Network Ledger" description="OpenDot-local keeps your work on this computer. Inspect every outbound request, configure search endpoints, or switch on strict offline mode.">
          <PrivacyView />
        </Section>

        <Section
          eyebrow="Security & Secrets"
          title="Saved Logins"
          description="Your dots can securely use these to log into websites. Credentials are encrypted locally (DPAPI on Windows, Keychain on macOS), typed directly into the browser, and never sent to any remote servers."
        >
          <div className="space-y-3">
            {passwords.length > 0 ? (
              <div className="surface divide-y divide-black/[0.06]">
                {passwords.map((p) => (
                  <div key={p.id} className="flex items-center gap-3 py-2 pr-2 pl-4">
                    <KeyRound className="size-3.5 text-foreground/40" strokeWidth={1.75} />
                    <span className="w-40 truncate text-[14px]">{p.site}</span>
                    <span className="min-w-0 flex-1 truncate text-body-sm text-foreground/55">{p.username}</span>
                    <span className="font-mono text-[12px] tracking-widest text-foreground/35">••••••••</span>
                    <RemoveButton label="Delete password" onClick={() => start(() => deletePassword(p.id))} />
                  </div>
                ))}
              </div>
            ) : (
              <Empty>No saved logins yet.</Empty>
            )}
            <form
              className="surface space-y-3 p-4"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                start(async () => {
                  const err = await savePassword(form.site, form.username, form.password);
                  setError(err);
                  if (!err) setForm({ site: "", username: "", password: "" });
                });
              }}
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <input className="field" placeholder="Site, e.g. github.com" value={form.site} onChange={(e) => setForm({ ...form, site: e.target.value })} />
                <input className="field" placeholder="Username or email" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
                <input className="field" type="password" placeholder="Password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </div>
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-1.5 text-caption text-foreground/45">
                  <Lock className="size-3" strokeWidth={2} /> AES-256-GCM encrypted (DPAPI / Keychain)
                </span>
                {error && <span className="text-caption text-destructive">{error}</span>}
                <button className="btn-primary ml-auto h-8 px-3 text-[13px]" disabled={pending}>
                  Save login
                </button>
              </div>
            </form>
          </div>
        </Section>

        <Section eyebrow="Approvals" title="Rules for all dots" description="These apply to every dot, on top of each dot's own rules.">
          <RuleEditor dotId={null} name="a dot" />
        </Section>

        <Section
          id="connectors"
          eyebrow="Connectors"
          title="Connectors & External Tools"
          description="Connect email, calendar and GitHub directly, or add your own MCP servers."
        >
          <div className="space-y-6">
            <div>
              <div className="text-[14px] font-medium mb-1">Email, calendar and GitHub (built in)</div>
              <div className="text-body-sm text-foreground/55 mb-3">
                Connects straight from this computer to your provider. No broker. Your credentials are stored encrypted here.
              </div>
              <ConnectionsSection />
            </div>

            <div className="border-t border-black/[0.06] pt-5">
              <div className="text-[14px] font-medium mb-1">Your own tools (MCP, no broker)</div>
              <div className="text-body-sm text-foreground/55 mb-3">
                Run MCP servers on this machine. Tools and credentials stay local in your OS vault.
              </div>
              <McpSection />
            </div>

          </div>
        </Section>

        <Section
          id="phone"
          eyebrow="Phone"
          title="Use OpenDot from your phone"
          description="Chat with your dots and approve their actions from your phone. The work still runs on this computer, using its GPU. Only phones you pair can connect, and only over your Wi-Fi, encrypted."
        >
          <div className="space-y-4">
            <PhoneSection />
            <PhonePushSection />
          </div>
        </Section>

        <Section eyebrow="Notifications" title="Desktop notifications" description={'Get notified when a dot finishes something or needs you.'}>
          <div className="surface flex items-center gap-3 p-4">
            <Bell className="size-4 text-foreground/50" strokeWidth={1.5} />
            <span className="flex-1 text-body-sm">
              {permission === "granted"
                ? "Notifications are on."
                : permission === "denied"
                  ? "Notifications are blocked in your browser settings."
                  : permission === "unsupported"
                    ? "This browser doesn't support notifications."
                    : "Notifications are off."}
            </span>
            {permission === "default" && (
              <button className="btn-primary h-8 px-3 text-[13px]" onClick={() => Notification.requestPermission().then(() => force((n) => n + 1))}>
                Turn on
              </button>
            )}
            {permission === "granted" && <span className="rounded-xs bg-success/12 px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-success uppercase">On</span>}
          </div>
        </Section>
      </div>
    </div>
  );
}

function OllamaCard() {
  const computer = useStore((s) => s.computer);
  return (
    <div className="surface mb-3 p-4">
      <div className="flex items-center gap-3">
        <div className="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Cpu className="size-5" />
        </div>
        <div className="flex-1">
          <div className="text-[14px] font-medium flex items-center gap-2">
            Ollama Local AI
          </div>
          <div className="text-body-sm text-foreground/55">
            Running locally on <code>http://127.0.0.1:11434</code>. Free, private, and offline-capable.
          </div>
        </div>
      </div>
    </div>
  );
}

function ModelManagerCard() {
  const [state, setState] = useState<Awaited<ReturnType<typeof getModelManagerState>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const refresh = () => {
    start(async () => {
      try {
        setState(await getModelManagerState());
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  useEffect(() => {
    refresh();
  }, []);

  const connected = state?.connected ?? false;
  const defaultInstalled = state?.defaultInstalled ?? false;
  const profile = state?.profile;
  const browser = state?.browser;
  const statusRows = [
    ["Ollama", connected ? "Running" : "Missing or stopped", connected],
    ["Recommended model", defaultInstalled ? "Installed" : "Not installed", defaultInstalled],
    ["Docker", profile?.docker ? "Running" : "Not running", Boolean(profile?.docker)],
    ["GPU / VRAM", profile?.gpu ? `${profile.gpu}${profile.vramGB ? ` · ${profile.vramGB.toFixed(1)} GB` : ""}` : "No dedicated GPU detected", Boolean(profile?.gpu)],
    ["RAM", profile ? `${profile.ramGB.toFixed(1)} GB` : "Checking", Boolean(profile?.ramGB && profile.ramGB >= 8)],
    ["Disk", profile?.diskFreeGB ? `${profile.diskFreeGB.toFixed(1)} GB free` : "Unknown", Boolean(profile?.diskFreeGB && profile.diskFreeGB >= 8)],
    ["Browser", browser?.ok ? `${browser.channel} ready` : "Browser engine missing", Boolean(browser?.ok)],
  ] as const;

  return (
    <div className="surface mb-3 overflow-hidden">
      <div className="border-b border-black/[0.06] px-4 pt-4 pb-3">
        <div className="text-[14px] font-medium">Models</div>
        <div className="mt-1 text-body-sm text-foreground/55">
          OpenDot-local detects your computer and recommends an original model from the Ollama library. Download one, then choose it as the default.
        </div>
      </div>

      <ModelSetup onChanged={refresh} />

      <div className="border-t border-black/[0.06] px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="eyebrow">First-run health</div>
          <button className="btn-quiet h-7 px-2 text-[12px]" onClick={refresh} disabled={pending}>
            <RefreshCw className={`size-3 ${pending ? "animate-spin" : ""}`} strokeWidth={1.75} /> Check again
          </button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {statusRows.map(([label, value, ok]) => (
            <div key={label} className="flex items-center gap-2 rounded-md border border-black/[0.08] bg-background px-3 py-2">
              <span className={`size-1.5 rounded-full ${ok ? "bg-success" : "bg-warning"}`} />
              <span className="w-24 shrink-0 text-caption text-foreground/45">{label}</span>
              <span className="min-w-0 flex-1 truncate text-body-sm">{value}</span>
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {!connected && <a className="btn-secondary h-8 px-3 text-[13px]" href="https://ollama.com/download" target="_blank" rel="noreferrer">Install Ollama</a>}
          {profile && !profile.docker && (
            <button className="btn-secondary h-8 px-3 text-[13px]" onClick={() => start(async () => { const err = await startDockerDesktop(); setError(err); refresh(); })} disabled={pending}>
              Start Docker
            </button>
          )}
          {browser && !browser.ok && (
            <button className="btn-secondary h-8 px-3 text-[13px]" onClick={() => start(async () => { const err = await installBrowserEngine(); setError(err); refresh(); })} disabled={pending}>
              Install browser engine
            </button>
          )}
        </div>
      </div>

      <PerformanceTuningSection />
      {error && <div className="border-t border-black/[0.06] px-4 py-2.5 text-caption text-destructive">{error}</div>}
    </div>
  );
}

function PerformanceTuningSection() {
  const [tuningData, setTuningData] = useState<{ tuning: any; perfMode: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const loadTuning = () => {
    import("@/app/model-actions").then(({ getTuning }) => {
      getTuning().then(setTuningData).catch(() => {});
    });
  };

  useEffect(() => {
    loadTuning();
  }, []);

  const handleModeChange = (mode: string) => {
    start(async () => {
      const { setPerfMode } = await import("@/app/model-actions");
      await setPerfMode(mode);
      loadTuning();
    });
  };

  const copyText = (txt: string, label: string) => {
    navigator.clipboard.writeText(txt);
    setCopiedCmd(label);
    setTimeout(() => setCopiedCmd(null), 2500);
  };

  return (
    <div className="border-t border-black/[0.06] px-4 py-4 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="text-[14px] font-medium">Hardware Performance Mode</div>
          <div className="text-body-sm text-foreground/55 mt-0.5">
            Controls context window size and memory usage for local models.
          </div>
        </div>
        <select
          value={tuningData?.perfMode || "auto"}
          onChange={(e) => handleModeChange(e.target.value)}
          disabled={pending}
          className="input h-8 px-2 text-[13px] bg-background w-36"
        >
          <option value="auto">Auto (Hardware)</option>
          <option value="quality">Quality (16k)</option>
          <option value="balanced">Balanced (8k)</option>
          <option value="fast">Fast (4k)</option>
        </select>
      </div>

      {tuningData && (
        <div className="rounded-lg bg-black/[0.03] p-3 text-caption text-foreground/75">
          <span className="font-semibold text-foreground/90 capitalize">{tuningData.tuning.mode} Mode:</span> {tuningData.tuning.reason} (Context: {tuningData.tuning.numCtx.toLocaleString()} tokens)
        </div>
      )}

      {/* Make it faster recommendations */}
      <div className="rounded-xl border border-black/[0.08] bg-background p-4 space-y-3">
        <div className="font-medium text-[14px]">Make it faster (Ollama Server Optimizations)</div>
        <p className="text-caption text-foreground/60 leading-relaxed">
          Enable Flash Attention and quantized KV-cache in your system environment to increase throughput:
        </p>
        <div className="space-y-2 pt-1">
          <div className="flex items-center justify-between gap-2 rounded bg-black/[0.03] px-3 py-2 text-caption font-mono">
            <span className="truncate">setx OLLAMA_FLASH_ATTENTION 1 && setx OLLAMA_KV_CACHE_TYPE q8_0</span>
            <button
              type="button"
              onClick={() => copyText("setx OLLAMA_FLASH_ATTENTION 1\nsetx OLLAMA_KV_CACHE_TYPE q8_0", "win")}
              className="btn-secondary h-6 px-2 text-[11px] shrink-0"
            >
              {copiedCmd === "win" ? "Copied!" : "Copy (Windows)"}
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 rounded bg-black/[0.03] px-3 py-2 text-caption font-mono">
            <span className="truncate">launchctl setenv OLLAMA_FLASH_ATTENTION 1</span>
            <button
              type="button"
              onClick={() => copyText("launchctl setenv OLLAMA_FLASH_ATTENTION 1\nlaunchctl setenv OLLAMA_KV_CACHE_TYPE q8_0", "mac")}
              className="btn-secondary h-6 px-2 text-[11px] shrink-0"
            >
              {copiedCmd === "mac" ? "Copied!" : "Copy (macOS)"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}


function CloudBoostCard() {
  const [config, setConfig] = useState<{ baseUrl: string; modelId: string; hasKey: boolean } | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelId, setModelId] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    import("@/app/cloud-actions").then(({ getCloudBoostConfig }) =>
      getCloudBoostConfig()
        .then((c) => {
          setConfig(c);
          setBaseUrl(c.baseUrl);
          setModelId(c.modelId);
        })
        .catch(() => {}),
    );
  }, []);

  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      setMessage(null);
      try {
        await fn();
      } catch (err) {
        setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
      }
    });

  const save = () =>
    run(async () => {
      const { saveCloudBoost } = await import("@/app/cloud-actions");
      const c = await saveCloudBoost({ baseUrl, modelId, key: apiKey });
      setConfig(c);
      setApiKey("");
      setMessage({ ok: true, text: c.hasKey ? "Saved. Press Test to check it works." : "Saved. Add a key to use it." });
    });

  const test = () =>
    run(async () => {
      const { testCloudBoost } = await import("@/app/cloud-actions");
      const r = await testCloudBoost();
      setMessage(r.ok ? { ok: true, text: `Works. ${modelId} answered “${r.reply}” in ${(r.ms / 1000).toFixed(1)} s.` } : { ok: false, text: r.error });
    });

  const remove = () =>
    run(async () => {
      const { removeCloudBoostKey } = await import("@/app/cloud-actions");
      setConfig(await removeCloudBoostKey());
      setMessage({ ok: true, text: "Key removed. Dots use your local models only." });
    });

  const changed = config !== null && (baseUrl !== config.baseUrl || modelId !== config.modelId || apiKey.trim() !== "");

  return (
    <div className="surface mb-6 p-4">
      <div className="mb-3 flex items-center gap-3">
        <span className={`size-2 shrink-0 rounded-full ${config?.hasKey ? "bg-success" : "bg-foreground/20"}`} />
        <div className="flex-1">
          <div className="text-[14px] font-medium">Cloud Boost (Optional)</div>
          <div className="text-body-sm text-foreground/55">
            Use a model from an OpenAI-compatible provider for harder tasks. Only dots you switch to it use it: pick “{config?.modelId || "your model"} (Cloud)” in a dot&apos;s model menu. What that dot reads and writes is then sent to the provider.
          </div>
        </div>
      </div>
      <div className="space-y-3 pt-2">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="eyebrow mb-1 block">Base URL</label>
            <input type="text" className="w-full rounded border border-black/10 px-3 py-1.5 font-mono text-body-sm" value={baseUrl} disabled={!config} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
          </div>
          <div>
            <label className="eyebrow mb-1 block">Model ID</label>
            <input type="text" className="w-full rounded border border-black/10 px-3 py-1.5 font-mono text-body-sm" value={modelId} disabled={!config} onChange={(e) => setModelId(e.target.value)} placeholder="gpt-4o-mini" />
          </div>
        </div>
        <div>
          <label className="eyebrow mb-1 block">API Key</label>
          <input
            type="password"
            className="w-full rounded border border-black/10 px-3 py-1.5 font-mono text-body-sm"
            value={apiKey}
            disabled={!config}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={config?.hasKey ? "A key is saved. Type a new one only to replace it." : "sk-..."}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={save} disabled={pending || !changed || (!config?.hasKey && !apiKey.trim())} className="btn-primary h-8 px-3 text-[13px] disabled:opacity-50">
            {pending ? "Working…" : "Save"}
          </button>
          <button onClick={test} disabled={pending || !config?.hasKey || changed} className="btn-secondary h-8 px-3 text-[13px] disabled:opacity-50" title={changed ? "Save first" : undefined}>
            Test
          </button>
          {config?.hasKey && (
            <button onClick={remove} disabled={pending} className="btn-quiet h-8 px-3 text-[13px]">
              Remove key
            </button>
          )}
          {changed && <span className="text-caption text-foreground/50">Not saved yet</span>}
        </div>
        {message && <p className={`text-body-sm ${message.ok ? "text-success" : "text-destructive"}`}>{message.text}</p>}
      </div>
    </div>
  );
}
