import * as runtime from "@/server/agent/runtime";
import * as repo from "@/server/repo";
import { REMOTE_HEADER } from "@/server/phone/gateway";

// Approve or decline from a phone notification. Paired phones only (through the gateway);
// JSON only, so a plain web form elsewhere cannot send it.
export async function POST(req: Request) {
  if (!req.headers.get(REMOTE_HEADER)) return Response.json({ error: "For paired phones only." }, { status: 403 });
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return Response.json({ error: "Send JSON." }, { status: 415 });
  let body: { id?: unknown; choice?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Send JSON." }, { status: 400 });
  }
  const id = typeof body.id === "string" ? body.id : "";
  const choice = body.choice === "approve" || body.choice === "deny" ? body.choice : null;
  if (!id || !choice) return Response.json({ error: "Need id and choice (approve or deny)." }, { status: 400 });
  const card = repo.getMessage(id)?.card;
  if (!card) return Response.json({ error: "No such request." }, { status: 404 });
  if (card.status !== "pending") return Response.json({ ok: true, status: card.status });
  if (card.kind !== "approval") return Response.json({ error: "This one needs an answer; open the app." }, { status: 409 });
  // The approved action may take a while; the phone hears the result from the feed.
  void runtime.resolveCard(id, choice).catch(() => {});
  return Response.json({ ok: true, status: choice === "approve" ? "approved" : "denied" });
}
