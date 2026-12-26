import "server-only";
// What the OpenDot phone app needs to buzz: approvals waiting for an answer, and other notifications.
// It goes only to paired phones over the Wi-Fi gateway, so it can carry the details (nothing passes a third party).

import * as repo from "../repo";
import type { Message, ServerEvent } from "@/lib/types";

export type PhoneCard = { id: string; dotId: string; dot: string; kind: "approval" | "question"; title: string; detail: string | null; options: string[] };

export type FeedEvent =
  | { type: "cards"; cards: PhoneCard[] } // everything pending, sent first: the app drops notifications not in it
  | { type: "card"; card: PhoneCard }
  | { type: "card_done"; id: string }
  | { type: "notify"; dotId: string; title: string; body: string };

function toCard(m: Message): PhoneCard | null {
  if (m.role !== "card" || !m.card || m.card.status !== "pending") return null;
  return {
    id: m.id,
    dotId: m.dotId,
    dot: repo.getDot(m.dotId)?.name ?? "A dot",
    kind: m.card.kind,
    title: m.card.title,
    detail: m.card.detail?.slice(0, 600) ?? null,
    options: m.card.options ?? [],
  };
}

export function pendingPhoneCards(): PhoneCard[] {
  return repo
    .listDots()
    .flatMap((d) => repo.pendingCards(d.id))
    .map(toCard)
    .filter((c): c is PhoneCard => c !== null);
}

/** Turns an app event into what the phone needs, or null. */
export function feedEventFor(ev: ServerEvent): FeedEvent | null {
  if (ev.type === "message" && ev.data.role === "card") {
    const card = toCard(ev.data);
    return card ? { type: "card", card } : { type: "card_done", id: ev.data.id };
  }
  // "… needs you" is the card itself, already sent above.
  if (ev.type === "notify" && !/ needs you$/.test(ev.title)) return { type: "notify", dotId: ev.dotId, title: ev.title, body: ev.body.slice(0, 300) };
  return null;
}
