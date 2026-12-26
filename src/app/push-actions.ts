"use server";

import { headers } from "next/headers";
import { renderSVG } from "uqr";
import { REMOTE_HEADER } from "@/server/phone/gateway";
import { loadPush, newTopic, pushView, savePush, sendPush, type PushView } from "@/server/phone/push";

async function laptopOnly() {
  if ((await headers()).get(REMOTE_HEADER)) throw new Error("Change phone notifications on your laptop.");
}

export type PushPanel = PushView & { subscribeUrl: string; subscribeQr: string };

function panel(): PushPanel {
  const v = pushView();
  const subscribeUrl = `${v.server}/${v.topic}`;
  return { ...v, subscribeUrl, subscribeQr: renderSVG(subscribeUrl, { ecc: "M", border: 2 }) };
}

export async function getPushPanel(): Promise<PushPanel> {
  await laptopOnly();
  return panel();
}

export async function updatePush(input: { enabled?: boolean; finished?: boolean; details?: boolean; server?: string; token?: string | null; newTopic?: boolean }): Promise<PushPanel> {
  await laptopOnly();
  const p = loadPush();
  if (input.enabled !== undefined) p.enabled = input.enabled;
  if (input.finished !== undefined) p.finished = input.finished;
  if (input.details !== undefined) p.details = input.details;
  if (input.server !== undefined) p.server = input.server.trim() || "https://ntfy.sh";
  if (input.token !== undefined) p.token = input.token?.trim() || null;
  if (input.newTopic) p.topic = newTopic();
  savePush(p);
  return panel();
}

export async function testPush(): Promise<{ ok: true } | { ok: false; error: string }> {
  await laptopOnly();
  try {
    await sendPush(loadPush(), { title: "OpenDot test", body: "If you can read this, phone notifications work.", urgent: false });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
