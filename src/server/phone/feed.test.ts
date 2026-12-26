// The phone app's feed and its Approve / Decline endpoint.
import assert from "node:assert/strict";
import { onEvent } from "../bus";
import * as repo from "../repo";
import { feedEventFor, pendingPhoneCards, type FeedEvent } from "./feed";
import { REMOTE_HEADER } from "./gateway";
import { POST as answer } from "../../app/api/phone/card/route";
import { GET as feed } from "../../app/api/phone/feed/route";

const post = (body: unknown, headers: Record<string, string> = { [REMOTE_HEADER]: "device-1", "content-type": "application/json" }) =>
  answer(new Request("http://127.0.0.1:3100/api/phone/card", { method: "POST", headers, body: JSON.stringify(body) }));

async function main() {
  const dot = repo.createDot({ name: "Scout", purpose: "test" });
  const card = repo.addMessage({ dotId: dot.id, role: "card", text: "", card: { kind: "approval", status: "pending", title: "Send an email to me", detail: "Subject: Test", tool: "email_send" } });
  const question = repo.addMessage({ dotId: dot.id, role: "card", text: "", card: { kind: "question", status: "pending", title: "Which folder?", options: ["A", "B"] } });

  const cards = pendingPhoneCards().filter((c) => c.dotId === dot.id);
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.find((c) => c.id === card.id), { id: card.id, dotId: dot.id, dot: "Scout", kind: "approval", title: "Send an email to me", detail: "Subject: Test", options: [] });
  console.log("PASS: pending approvals are listed with their dot and details");

  assert.equal(feedEventFor({ type: "notify", dotId: dot.id, title: "Scout needs you", body: "x" }), null, "the card itself is the notification");
  assert.deepEqual(feedEventFor({ type: "notify", dotId: dot.id, title: "Scout", body: "Done." }), { type: "notify", dotId: dot.id, title: "Scout", body: "Done." });
  assert.equal(feedEventFor({ type: "message", data: { ...card, role: "dot" } }), null);
  console.log("PASS: notifications are passed on, without doubling the approval");

  // Only through the gateway, and only as JSON.
  assert.equal((await post({ id: card.id, choice: "approve" }, { "content-type": "application/json" })).status, 403);
  assert.equal((await post({ id: card.id, choice: "approve" }, { [REMOTE_HEADER]: "device-1", "content-type": "text/plain" })).status, 415);
  assert.equal((await post({ id: card.id, choice: "maybe" })).status, 400);
  assert.equal((await post({ id: "msg_nope", choice: "deny" })).status, 404);
  assert.equal((await post({ id: question.id, choice: "approve" })).status, 409, "a question needs a real answer");
  assert.equal((await feed(new Request("http://127.0.0.1:3100/api/phone/feed"))).status, 403);
  assert.equal(repo.getMessage(card.id)?.card?.status, "pending");
  console.log("PASS: answers are accepted only from paired phones, as JSON, for approvals");

  // The feed sends what is pending, then the change when the phone answers.
  const ctrl = new AbortController();
  const res = await feed(new Request("http://127.0.0.1:3100/api/phone/feed", { headers: { [REMOTE_HEADER]: "device-1" }, signal: ctrl.signal }));
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const next = async (): Promise<FeedEvent> => {
    const { value } = await reader.read();
    return JSON.parse(new TextDecoder().decode(value).replace(/^data: /, ""));
  };
  const first = await next();
  assert.equal(first.type, "cards");
  assert.ok(first.type === "cards" && first.cards.some((c) => c.id === card.id));

  const seen: string[] = [];
  const off = onEvent((ev) => ev.type === "message" && ev.data.id === card.id && seen.push(ev.data.card?.status ?? ""));
  const ok = await post({ id: card.id, choice: "deny" });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, status: "denied" });
  for (let i = 0; i < 40 && repo.getMessage(card.id)?.card?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(repo.getMessage(card.id)?.card?.status, "denied");
  assert.deepEqual(await next(), { type: "card_done", id: card.id });
  assert.deepEqual(await (await post({ id: card.id, choice: "approve" })).json(), { ok: true, status: "denied" }, "answering twice changes nothing");
  off();
  ctrl.abort();
  console.log("PASS: declining from the phone works and the feed reports it done");
}

main().then(
  () => setTimeout(() => process.exit(0), 200),
  (err) => {
    console.error(err);
    setTimeout(() => process.exit(1), 200);
  },
);
