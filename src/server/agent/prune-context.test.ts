import assert from "node:assert/strict";
import { pruneMessagesForContext } from "./runtime";
import type { ChatMessage, ToolDefinition } from "../llm";

const system: ChatMessage = { role: "system", content: "s".repeat(4000) };
const request: ChatMessage = { role: "user", content: "THE TASK: compare these pages", pinned: true };
const step = (i: number, size: number): ChatMessage[] => [
  { role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_page", arguments: "{}" } }] },
  { role: "tool", name: "read_page", tool_call_id: `c${i}`, content: `page ${i} ` + "x".repeat(size) },
];
const tools = [{ type: "function", function: { name: "t", description: "t".repeat(9000), parameters: {} } }] as unknown as ToolDefinition[];

const tokens = (m: ChatMessage[]) => m.reduce((n, x) => n + Math.ceil((x.content.length + (x.tool_calls ? JSON.stringify(x.tool_calls).length : 0)) / 3.5) + 10, 0);
const limit = (ctx: number) => ctx - 1500 - Math.ceil(JSON.stringify(tools).length / 3.5);

/** Every tool result must follow the assistant message that asked for it. */
function assertPaired(out: ChatMessage[]) {
  const asked = new Set<string>();
  for (const m of out) {
    for (const c of m.tool_calls ?? []) asked.add(c.id);
    if (m.role === "tool") assert.ok(asked.has(m.tool_call_id!), `orphan tool result ${m.tool_call_id}`);
  }
}

function check(label: string, messages: ChatMessage[], ctx: number) {
  const out = pruneMessagesForContext(messages, tools, ctx);
  assert.equal(out[0], system, `${label}: system prompt first`);
  assert.ok(out.some((m) => m.content.startsWith("THE TASK")), `${label}: the request was dropped`);
  assert.equal(out.at(-1)!.tool_call_id, messages.at(-1)!.tool_call_id, `${label}: newest result kept`);
  assert.ok(tokens(out) <= limit(ctx), `${label}: ${tokens(out)} tokens is over ${limit(ctx)}`);
  assertPaired(out);
  console.log(`PASS: ${label}`);
  return out;
}

// Three page reads at 8k used to leave only the system prompt and the last step.
const three = [system, request, ...step(1, 6000), ...step(2, 6000), ...step(3, 6000)];
const out = check("long task at 8k", three, 8192);
assert.ok(out.at(-1)!.content.length > 5900, "newest result should stay whole when there is room");
assert.ok(out.some((m) => m.content.includes("[Shortened")), "older results should be shortened, not lost");

check("20 steps at 8k", [system, request, ...Array.from({ length: 20 }, (_, i) => step(i, 8000)).flat()], 8192);
check("one huge result", [system, request, ...step(1, 60_000)], 8192);
check("retry nudge does not replace the request", [system, request, { role: "assistant", content: "I cannot" }, { role: "user", content: "Do not refuse." }, ...step(1, 30_000)], 8192);

const fits = [system, request, ...step(1, 100)];
assert.deepEqual(pruneMessagesForContext(fits, tools, 16384), fits);
console.log("PASS: nothing changes when everything fits");

assert.equal(three[3].content.length, "page 1 ".length + 6000, "input messages must not be modified");
console.log("PASS: input left untouched");
