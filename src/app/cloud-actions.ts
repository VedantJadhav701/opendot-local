"use server";

import { headers } from "next/headers";
import { getSetting, setSetting } from "@/server/db";
import { REMOTE_HEADER } from "@/server/phone/gateway";

export type CloudBoostConfig = { baseUrl: string; modelId: string; hasKey: boolean };
type TestResult = { ok: true; reply: string; ms: number } | { ok: false; error: string };

async function laptopOnly() {
  if ((await headers()).get(REMOTE_HEADER)) throw new Error("Change Cloud Boost on your laptop.");
}

/** The saved settings. The key itself never goes to the browser. */
export async function getCloudBoostConfig(): Promise<CloudBoostConfig> {
  const { hasCloudBoostKey } = await import("@/server/vault");
  return {
    baseUrl: getSetting("cloud_boost_url") || "",
    modelId: getSetting("cloud_boost_model") || "",
    hasKey: hasCloudBoostKey(),
  };
}

async function refresh() {
  const { resolveModels } = await import("@/server/llm");
  const { emit } = await import("@/server/bus");
  const { computerInfo } = await import("@/server/snapshot");
  await resolveModels();
  emit({ type: "computer", data: computerInfo() });
}

/** Saves the address and model; the key only when a new one is typed. */
export async function saveCloudBoost(input: { baseUrl: string; modelId: string; key?: string }): Promise<CloudBoostConfig> {
  await laptopOnly();
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  const modelId = input.modelId.trim();
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Enter the provider's address, like https://api.openai.com/v1.");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("Use an https:// address, so your key is sent encrypted.");
  if (!modelId) throw new Error("Enter the model ID.");
  setSetting("cloud_boost_url", baseUrl);
  setSetting("cloud_boost_model", modelId);
  if (input.key?.trim()) {
    const { saveCloudBoostKey } = await import("@/server/vault");
    saveCloudBoostKey(input.key);
  }
  await refresh();
  return getCloudBoostConfig();
}

export async function removeCloudBoostKey(): Promise<CloudBoostConfig> {
  await laptopOnly();
  const { saveCloudBoostKey } = await import("@/server/vault");
  saveCloudBoostKey("");
  await refresh();
  return getCloudBoostConfig();
}

/** Sends one short message ("Reply with OK") to the saved model, to check the address, key and model. */
export async function testCloudBoost(): Promise<TestResult> {
  await laptopOnly();
  const { getCloudBoostKey } = await import("@/server/vault");
  const { withNetReason } = await import("@/server/net/netlog");
  const key = getCloudBoostKey();
  const baseUrl = getSetting("cloud_boost_url");
  const model = getSetting("cloud_boost_model");
  if (!key || !baseUrl || !model) return { ok: false, error: "Save the address, model and key first." };
  const started = Date.now();
  try {
    const res = await withNetReason("cloud_boost_test", undefined, () =>
      fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, max_tokens: 200, temperature: 0, messages: [{ role: "user", content: "Reply with exactly: OK" }] }),
        signal: AbortSignal.timeout(60_000),
      }),
    );
    const text = await res.text();
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? " The key was refused."
          : res.status === 404
            ? " Check the address and the model ID."
            : res.status === 429
              ? " Too many requests or no credit left."
              : "";
      return { ok: false, error: `The provider answered ${res.status}.${hint} ${text.replaceAll(key, "<key>").slice(0, 200)}` };
    }
    const json = JSON.parse(text) as { choices?: { message?: { content?: string; reasoning_content?: string } }[] };
    const msg = json.choices?.[0]?.message;
    return { ok: true, reply: (msg?.content || msg?.reasoning_content || "(empty reply)").trim().slice(0, 200), ms: Date.now() - started };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    const why = e.name === "TimeoutError" ? "No answer within 60 seconds." : e.cause?.code === "ENOTFOUND" ? "That address could not be found." : e.message;
    return { ok: false, error: why };
  }
}
