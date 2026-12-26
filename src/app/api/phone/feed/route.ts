import { onEvent } from "@/server/bus";
import { feedEventFor, pendingPhoneCards, type FeedEvent } from "@/server/phone/feed";
import { REMOTE_HEADER } from "@/server/phone/gateway";

// Server-sent events for the OpenDot phone app: pending approvals first, then changes as they happen.
// Only through the phone gateway, which lets in paired phones only.
export async function GET(req: Request) {
  if (!req.headers.get(REMOTE_HEADER)) return new Response("For paired phones only.", { status: 403 });
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (ev: FeedEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      send({ type: "cards", cards: pendingPhoneCards() });
      const off = onEvent((ev) => {
        const out = feedEventFor(ev);
        if (out) send(out);
      });
      const ping = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 20_000);
      cleanup = () => {
        off();
        clearInterval(ping);
      };
      req.signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
