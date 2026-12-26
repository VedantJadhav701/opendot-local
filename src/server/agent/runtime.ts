import "server-only";
import { activeModel, getProvider } from "../llm";
import type { ChatMessage, FunctionToolCall, ToolDefinition } from "../llm";
import { isCloudModel } from "../llm/registry";
import { systemPrompt, type Trigger } from "./prompt";
import { findTool, setConsult, toolsForDot, toolsForRequest, type ToolDef, type ToolCtx } from "./tools";
import { review } from "./review";
import { addTaint, carriesPrivateText, clearTaint, decodeTaint, encodeTaint, isLabelled, LABEL_END, labelUntrusted, setTaint, taintOf, type Taint } from "./taint";
import { policyFor, type ToolPolicy } from "./tool-policy";
import { checkArgs, matchToolName } from "./tool-args";
import { RunGuard, type GuardState } from "./run-guard";
import { runTool } from "./run-tool";
import { endTool, finishRun, logModelCall, logTool, setRunStatus, startRun, takeInterrupted } from "./run-log";
import * as repo from "../repo";
import * as computer from "../computer";
import { emit } from "../bus";
import type { AppTrigger, Attachment, CardData, Dot, Routine } from "@/lib/types";
import * as files from "../files";
import { getTaskChunks } from "../context/db";
import { fetchSafe } from "./url-safety";

/** One piece of work, from a message (or routine, or event) to the answer. It can wait for the user in between. */
type Run = {
  id: string;
  dot: Dot;
  trigger: Trigger;
  signal: AbortSignal;
  guard: RunGuard;
  /** Earlier replies in the context that were written after reading the user's private accounts. */
  privateHistory: string;
  /** What the user typed themselves, so their own words are not mistaken for a leak. */
  userText: string;
};

/** A run that is waiting on a card, as saved in the database. */
type Pending = {
  responseId: string;
  calls: FunctionToolCall[];
  outputs: ChatMessage[];
  index: number;
  cardId: string | null;
  trigger: Trigger;
  messages?: ChatMessage[];
  run?: { id: string; taint: Taint; guard: GuardState; privateHistory: string; userText: string };
};

type InboxItem = { text: string; trigger: Trigger; conversationId: string; attachments?: Attachment[] };
type RunState = { running: boolean; abort: AbortController | null; inbox: InboxItem[]; after: (() => void)[]; runId?: string | null };

export const MAX_STEPS = Number(process.env.DOTS_MAX_STEPS || 40);
/** Steps a run always gets after an approval, even when it was near the limit. */
const STEPS_AFTER_APPROVAL = 5;

const tunings = new Map<string, { tuning: import("../models/tuning").Tuning; at: number }>();
async function currentTuning(model: string) {
  const cached = tunings.get(model);
  if (cached && Date.now() - cached.at < 60_000) return cached.tuning;
  const { detectCapabilities } = await import("../models/detector");
  const { resolveTuning } = await import("../models/tuning");
  const profile = await detectCapabilities();
  const perfMode = (repo.getSetting("perf_mode") as any) ?? "auto";
  const tuning = resolveTuning(profile, model, perfMode);
  tunings.set(model, { tuning, at: Date.now() });
  return tuning;
}

/** The context size used for this model, in tokens. */
async function contextLength(model: string): Promise<number> {
  const wanted = process.env.DOTS_CONTEXT_LENGTH ? Number(process.env.DOTS_CONTEXT_LENGTH) : (await currentTuning(model)).numCtx;
  return Math.min(Math.max(4096, wanted), 32768);
}

function isShoppingRequest(text: string): boolean {
  return /\b(find|best|buy|purchase|price|cheap|budget|headphone|headphones|earphone|earphones|earbuds|tws|laptop|phone|smartphone|monitor|keyboard|mouse|camera|tablet|watch|speaker)\b/i.test(text) &&
  (
    /\bunder\b/i.test(text) ||
    /\bbudget\b/i.test(text) ||
    /\bprice\b/i.test(text) ||
    /\bbest\b/i.test(text) ||
    /\bbuy\b/i.test(text) ||
    /₹|\brs\b|\binr\b/i.test(text)
  );
}

const REFUSAL_RE =
  /\b(?:i\s+(?:cannot|can't|can not|am unable|'m unable|don't have access|do not have access)|unable to (?:access|run|open|play|browse|check)|not widely recognized)\b/i;

function isRefusalText(text: string): boolean {
  return REFUSAL_RE.test((text || "").slice(0, 240));
}

const NOT_BRANDS = new Set([
  "best", "good", "great", "top", "cheap", "cheapest", "new", "latest", "the", "a", "an", "some", "any", "my",
  "for", "under", "nice", "better", "find", "buy", "wireless", "wired", "bluetooth", "gaming", "budget",
  "premium", "decent", "affordable", "in", "ear", "over", "on", "with", "and", "or", "of", "me", "show",
]);

// "best OnePlus headphones under 3000" -> "OnePlus". The brand must reach product_search, or other brands fill the list.
function extractBrand(text: string): string {
  const m = text.match(
    /\b([A-Za-z][A-Za-z0-9+-]{1,19})\s+(?:(?:wireless|wired|bluetooth|gaming|true|noise|cancelling|canceling|anc)\s+)*(?:headphones?|earphones?|earbuds?|tws|laptops?|phones?|smartphones?|monitors?|keyboards?|mice|mouse|cameras?|tablets?|speakers?|watch(?:es)?)\b/i
  );
  const word = m?.[1] ?? "";
  return NOT_BRANDS.has(word.toLowerCase()) ? "" : word;
}

function shoppingToolNames(): Set<string> {
  return new Set([
    "product_search",
    "product_details",
    "price_compare",
    "review_search",
    "compare_sources",
    "web_search",
    "open_url",
    "read_page",
    "inspect_page_links",
    "ask_user",
    "request_approval",
  ]);
}
const g = globalThis as unknown as { __dotsRuns?: Map<string, RunState> };
const runs = (g.__dotsRuns ??= new Map());
const state = (dotId: string): RunState => {
  let s = runs.get(dotId);
  if (!s) runs.set(dotId, (s = { running: false, abort: null, inbox: [], after: [] }));
  s.after ??= [];
  return s;
};

// ---------------------------------------------------------------- public API

export function sendMessage(dotId: string, text: string, attachments: Attachment[] = [], conversationId?: string) {
  const dot = repo.getDot(dotId);
  if (!dot) throw new Error("No such dot");
  const conv = conversationId ?? repo.latestConversationId(dotId);
  repo.addMessage({ dotId, role: "user", text, attachments, conversationId: conv });
  if (dot.status === "paused") {
    repo.addMessage({ dotId, role: "system", text: `${dot.name} is paused. Resume it to pick this up.`, conversationId: conv });
  }
  state(dotId).inbox.push({ text, trigger: { kind: "chat" }, attachments, conversationId: conv });
  void pump(dotId);
}

export function queueTask(dotId: string, text: string, conversationId: string) {
  const dot = repo.getDot(dotId);
  if (!dot) throw new Error("No such dot");
  repo.addMessage({ dotId, role: "activity", text: `Voice task · ${text}`, conversationId, channelId: null });
  if (dot.status === "paused") repo.addMessage({ dotId, role: "system", text: `${dot.name} is paused. Resume it to pick this up.`, conversationId });
  state(dotId).inbox.push({ text: `${text}\n\n(Asked on a voice call.)`, trigger: { kind: "chat" }, conversationId });
  void pump(dotId);
}

export function sendToChannel(channelId: string, text: string) {
  const ch = repo.getChannel(channelId);
  if (!ch) throw new Error("No such channel");
  repo.addMessage({ dotId: ch.leadId, role: "user", text, channelId });
  const members = ch.memberIds.map((id) => repo.getDot(id)).filter((d): d is Dot => Boolean(d));
  const mentioned = members.filter((d) => new RegExp(`@${d.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
  const responders = mentioned.length ? mentioned : members.filter((d) => d.id === ch.leadId);
  for (const d of responders) {
    if (d.status === "paused") {
      repo.addMessage({ dotId: d.id, role: "system", text: `${d.name} is paused.`, channelId });
      continue;
    }
    state(d.id).inbox.push({
      text: `[#${ch.name}] ${text}`,
      trigger: { kind: "channel", channelId, name: ch.name },
      conversationId: repo.workConversation(d.id, "channel", channelId, `#${ch.name}`),
    });
    void pump(d.id);
  }
}

export function runRoutine(routine: Routine) {
  const dot = repo.getDot(routine.dotId);
  if (!dot || dot.status === "paused" || !routine.enabled) return;
  repo.updateRoutine(routine.id, { lastRunAt: Date.now() });
  const conv = repo.workConversation(dot.id, "chat", `routine:${routine.id}`, `Routine · ${routine.name}`);
  repo.addMessage({ dotId: dot.id, role: "system", text: `Routine “${routine.name}” started`, from: `routine:${routine.name}`, conversationId: conv });
  state(dot.id).inbox.push({ text: `[Routine: ${routine.name}] ${routine.instruction}`, trigger: { kind: "routine", name: routine.name }, conversationId: conv });
  void pump(dot.id);
}

export function runTrigger(t: AppTrigger, event: Record<string, unknown>) {
  const dot = repo.getDot(t.dotId);
  if (!dot || dot.status === "paused" || !t.enabled) return;
  const conv = repo.workConversation(dot.id, "chat", `trigger:${t.id}`, `Trigger · ${t.name}`);
  repo.addMessage({ dotId: dot.id, role: "system", text: `Trigger “${t.name}” fired`, from: `trigger:${t.name}`, conversationId: conv });
  const data = labelUntrusted(`${t.toolkit} event`, JSON.stringify(event, null, 1).slice(0, 6000));
  state(dot.id).inbox.push({ text: `[Trigger: ${t.name}] ${t.instruction}\n\nWhat happened (${t.toolkit} event data):\n${data}`, trigger: { kind: "trigger", name: t.name }, conversationId: conv });
  void pump(dot.id);
}

export function stop(dotId: string) {
  const s = state(dotId);
  s.inbox = [];
  s.abort?.abort();
}

export function pause(dotId: string) {
  const dot = repo.getDot(dotId);
  if (!dot || dot.status === "paused") return;
  repo.updateDot(dotId, { status: "paused" });
  state(dotId).abort?.abort();
  repo.addMessage({ dotId, role: "system", text: `Paused. Any ongoing work was stopped, and ${dot.name} won't message you until you resume it.` });
  void computer.sleep(dotId).catch(() => {});
}

export function resume(dotId: string) {
  const dot = repo.getDot(dotId);
  if (!dot || dot.status !== "paused") return;
  const waiting = repo.pendingCards(dotId).length > 0;
  repo.updateDot(dotId, { status: waiting ? "waiting" : "idle" });
  repo.addMessage({ dotId, role: "system", text: `${dot.name} resumed.` });
  void pump(dotId);
}

export async function resolveCard(messageId: string, choice: "approve" | "deny" | "always" | "answer", answer?: string) {
  const msg = repo.getMessage(messageId);
  const card = msg?.card;
  if (!msg || !card || card.status !== "pending") return;
  const dot = repo.getDot(msg.dotId);
  if (!dot || dot.status === "paused") return;

  const convId = msg.conversationId ?? repo.latestConversationId(dot.id);
  const saved = repo.getPendingRun(messageId) ?? repo.threadOf(convId).pending;
  const pending = parsePending(saved);
  const approved = choice === "approve" || choice === "always";
  if (!pending || pending.cardId !== messageId) {
    // Nothing is waiting on this card any more. Say so, instead of showing "approved" when nothing will happen.
    repo.updateMessage(messageId, { card: { ...card, status: choice === "deny" ? "denied" : "expired", answer } });
    if (choice !== "deny") repo.addMessage({ dotId: dot.id, role: "system", text: "That request is too old to continue, so nothing was done. Ask again if you still want it.", conversationId: convId });
    return;
  }

  const status: CardData["status"] = choice === "answer" ? "answered" : approved ? "approved" : "denied";
  repo.updateMessage(messageId, { card: { ...card, status, answer } });
  if (choice === "always" && card.ruleAction) repo.addRule({ dotId: dot.id, action: card.ruleAction, decision: "allow" });

  await withRun(dot.id, async (signal) => {
    repo.deletePendingRun(messageId);
    repo.routeToConversation(dot.id, convId);
    repo.routeToChannel(dot.id, pending.trigger.kind === "channel" ? pending.trigger.channelId : null);
    // Pick up exactly where it stopped, including what the run had already read. An approval saved by an older
    // version has no record of that, so assume the worst.
    setTaint(dot.id, pending.run?.taint ?? { untrusted: true, private: true, history: true });
    const run: Run = {
      id: pending.run?.id ?? startRun(dot.id, convId, pending.trigger.kind),
      dot, trigger: pending.trigger, signal,
      guard: new RunGuard(pending.run?.guard),
      privateHistory: pending.run?.privateHistory ?? "",
      userText: pending.run?.userText ?? "",
    };
    state(dot.id).runId = run.id;
    setRunStatus(run.id, "running");
    run.guard.progressed();

    const call = pending.calls[pending.index];
    pending.cardId = null;
    // The saved copy holds the calls twice. Point both at the same objects, so corrections reach the model too.
    const asked = pending.messages?.findLast((m) => m.tool_calls?.length);
    if (asked) asked.tool_calls = pending.calls;

    const def = findTool(call.function.name);
    let outputText: string;
    if (def?.pause === "question") outputText = `The user answered: ${answer ?? ""}`;
    else if (def?.pause === "approval") outputText = approved ? "The user approved. Go ahead." : "The user denied this. Do not do it; tell them briefly what you'll do instead, if anything.";
    else {
      const checked = def ? checkArgs(def, call.function.arguments) : null;
      if (approved && def?.execute && checked?.ok) outputText = await execTool(run, def, checked.args);
      else if (approved) outputText = checked && !checked.ok ? checked.error : `${call.function.name} is no longer available.`;
      else {
        if (checked?.ok) run.guard.deny(call.function.name, checked.args);
        logTool(run.id, call.function.name, "blocked", "denied by the user");
        outputText = "The user denied this action. Don't retry it; continue without it or ask what they'd prefer.";
      }
    }

    pending.outputs.push({ role: "tool", name: call.function.name, tool_call_id: call.id, content: outputText });

    pending.index++;
    if (await processCalls(run, pending)) return;
    run.guard.endStep();
    const history = pending.messages && pending.messages.length > 0
      ? [...pending.messages, ...pending.outputs]
      : [...rebuildContextMessages(dot.id, ""), { role: "user" as const, content: "Continue." }, ...pending.outputs];
    await drive(run, history);
  });
}

/** After a restart: say so in the chats whose work was cut off. Nothing is resumed by itself, since part of it may have happened. */
export function recoverInterruptedRuns(): void {
  for (const { run, during } of takeInterrupted((dotId) => !state(dotId).running)) {
    const dot = repo.getDot(run.dotId);
    if (!dot || (run.conversationId && !repo.getConversation(run.conversationId))) continue;
    const def = during ? findTool(during) : undefined;
    const unsure = def && policyFor(def.name).changes ? ` It was in the middle of "${def.label}", so check whether that went through.` : "";
    repo.addMessage({ dotId: dot.id, role: "system", text: `OpenDot closed while ${dot.name} was working on this.${unsure} Say "continue" to pick it up.`, conversationId: run.conversationId, channelId: null });
  }
}

// ---------------------------------------------------------------- run loop

async function pump(dotId: string) {
  const s = state(dotId);
  if (s.running) return;
  const dot = repo.getDot(dotId);
  if (!dot || dot.status === "paused" || !s.inbox.length) return;

  const where = (i: InboxItem) => (i.trigger.kind === "channel" ? `channel:${i.trigger.channelId}` : `conv:${i.conversationId}`);
  const head = where(s.inbox[0]);
  let n = 0;
  while (n < s.inbox.length && where(s.inbox[n]) === head) n++;
  const batch = s.inbox.splice(0, n);
  const trigger = batch.find((b) => b.trigger.kind === "chat")?.trigger ?? batch[batch.length - 1].trigger;
  const attachments = batch.flatMap((b) => b.attachments ?? []);
  const conversationId = batch[0].conversationId;
  let text = batch.map((b) => b.text).join("\n\n");

  const voice = conversationId ? repo.takeVoiceTranscript(conversationId, dot.name) : "";
  if (voice) text = `[Voice call in this chat since your last turn — you (on the call) and the user said:]\n${voice}\n\n[Now:]\n${text}`;
  await withRun(dotId, (signal) => turn(dotId, text, trigger, signal, attachments, conversationId));
}

async function withRun(dotId: string, fn: (signal: AbortSignal) => Promise<void>) {
  const s = state(dotId);
  if (s.running) {
    s.after.push(() => void withRun(dotId, fn));
    return;
  }
  s.running = true;
  s.runId = null;
  s.abort = new AbortController();
  const startedAt = Date.now();
  repo.updateDot(dotId, { status: "working" });
  try {
    await fn(s.abort.signal);
    if (s.runId) finishRun(s.runId, s.abort.signal.aborted ? "stopped" : "done");
  } catch (err) {
    const stopped = s.abort.signal.aborted;
    const reason = err instanceof Error ? err.message : String(err);
    if (s.runId) finishRun(s.runId, stopped ? "stopped" : "failed", stopped ? undefined : reason);
    if (!stopped) {
      console.error("[dots] run failed", err);
      repo.addMessage({ dotId, role: "system", text: /ECONNREFUSED/.test(reason) ? "The model isn't answering. Check that Ollama is running, then send your message again." : `Something went wrong: ${reason}` });
    }
  } finally {
    s.running = false;
    s.runId = null;
    s.abort = null;
    repo.routeToChannel(dotId, null);
    repo.setActivity(dotId, null);
    const dot = repo.getDot(dotId);
    if (dot && dot.status !== "paused") {
      repo.updateDot(dotId, { status: repo.pendingCards(dotId).length ? "waiting" : "idle" });
      notifyFinished(dot, startedAt);
    }
    repo.routeToConversation(dotId, null);
    const next = dot?.status !== "paused" ? s.after.shift() : undefined;
    if (next) next();
    else if (dot?.status !== "paused" && s.inbox.length) void pump(dotId);
  }
}

function notifyFinished(dot: Dot, since: number) {
  const fresh = repo.dotMessages(dot.id, 20).filter((m) => m.createdAt >= since && (m.role === "dot" || m.role === "card"));
  const last = fresh[fresh.length - 1];
  if (!last || last.title) return;
  const body = last.role === "card" ? `Needs your approval: ${last.card?.title ?? ""}` : last.text;
  emit({ type: "notify", dotId: dot.id, title: last.role === "card" ? `${dot.name} needs you` : dot.name, body: body.slice(0, 160) });
}

async function preprocessUrls(text: string, dotId: string): Promise<string> {
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  if (!urlMatch) return text;

  const url = urlMatch[0].replace(/[.,;)]+$/, "");
  const lowerText = text.toLowerCase();
  const isPdfUrl = url.toLowerCase().endsWith(".pdf") || lowerText.includes("download");

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const res = await fetchSafe(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout));

    if (res.ok) {
      const arrayBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      const { extractPdf, isPdfBuffer } = await import("../context/pdf");

      if (isPdfBuffer(buf) || url.toLowerCase().endsWith(".pdf")) {
        const pdfRes = await extractPdf(buf);
        const { chunkText } = await import("../context/chunker");
        const { saveChunks } = await import("../context/db");

        const fileName = url.split("/").pop() || "downloaded.pdf";
        const taskId = `task_preroute_${Date.now()}`;
        const chunks = chunkText({
          text: pdfRes.fullText,
          source: fileName,
          taskId,
          dotId,
        });
        saveChunks(chunks);

        return `${text}\n\n[URL indexed locally: ${url}. Extracted PDF ${pdfRes.pageCount} pages into ${chunks.length} chunks. Use document search tools when needed.]`;
      } else {
        const html = buf.toString("utf-8");
        const cleanText = html
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<[^>]+>/g, "\n")
          .replace(/\n\s*\n/g, "\n")
          .trim();

        const { chunkText } = await import("../context/chunker");
        const { saveChunks } = await import("../context/db");

        const taskId = `url_preroute_${Date.now()}`;
        const chunks = chunkText({ text: cleanText, source: url, taskId, dotId });
        saveChunks(chunks);

        return `${text}\n\n[URL indexed locally: ${url}. ${chunks.length} chunks stored in chunk_store. Use open_url/read_page for current page content.]`;
      }
    }
  } catch (err) {
    console.error("[dots] URL pre-routing failed:", err);
  }
  return text;
}

async function turn(dotId: string, text: string, trigger: Trigger, signal: AbortSignal, attachments: Attachment[], conversationId: string) {
  repo.routeToConversation(dotId, conversationId);
  repo.routeToChannel(dotId, trigger.kind === "channel" ? trigger.channelId : null);
  const dot = repo.getDot(dotId)!;
  const run: Run = { id: startRun(dotId, conversationId, trigger.kind), dot, trigger, signal, guard: new RunGuard(), privateHistory: "", userText: "" };
  state(dotId).runId = run.id;

  clearTaint(dotId);
  // What fired a trigger was written by other people (an email subject, an issue title).
  if (trigger.kind === "trigger") addTaint(dotId, { untrusted: true, private: true });

  const processedText = await preprocessUrls(text, dotId);
  if (processedText !== text) addTaint(dotId, { untrusted: true });

  // Earlier replies come back as context. If they were written after reading outside or private text, that still counts.
  const past = historyFor(dotId, [text, processedText]);
  addTaint(dotId, { history: past.taint.untrusted });
  run.privateHistory = past.privateText;
  run.userText = trigger.kind === "trigger" ? "" : `${past.userText}\n${text}`;

  const request = userInput(dotId, processedText, attachments);
  if (attachments.length && request.content.includes("<untrusted_text ")) addTaint(dotId, { untrusted: true });

  await drive(run, [...past.messages, { ...request, pinned: true }]);
}

const LAST_STEP_NOTE =
  "You can't use more tools in this turn. Answer the user now with what you have: what you found or did, and what is still missing or failed.";
const STUCK_NOTE =
  "Your last few tool calls did not work. Do something clearly different, or tell the user what you tried and the exact error.";

async function drive(run: Run, messages: ChatMessage[]) {
  const { dot, signal, guard } = run;
  const resumed = guard.steps > 0;
  const limit = resumed ? Math.max(MAX_STEPS, guard.steps + STEPS_AFTER_APPROVAL) : MAX_STEPS;
  let usedTools = resumed;
  let refusalRetried = false;
  let emptyRetried = false;
  let wideTools = false;
  let wrapUp = false;

  if (!resumed) await shoppingResearch(run, messages);

  while (guard.steps < limit) {
    signal.throwIfAborted();
    const step = guard.countStep();
    const last = wrapUp || step >= limit;
    if (last) messages.push({ role: "system", content: LAST_STEP_NOTE });

    const answer = await respond(run, messages, { omitTools: last, wideTools, hideRefusal: !usedTools && !refusalRetried && !last });
    const calls = last ? [] : answer.tool_calls ?? [];

    if (!calls.length) {
      const text = (answer.content || "").trim();
      if (!last && !usedTools && !refusalRetried && isRefusalText(text)) {
        // Small models refuse before trying. One retry with every tool exposed and a firm nudge.
        refusalRetried = true;
        wideTools = true;
        messages.push({
          role: "user",
          content:
            "Do not refuse. You can act on this computer with tools: run_command (shell), open_url, read_page, web_search, read_file, write_file. Pick one and do the task now. If it fails, report the exact tool error.",
        });
        continue;
      }
      if (text) return;
      if (!last && !emptyRetried) {
        emptyRetried = true;
        messages.push({ role: "user", content: "Your last reply was empty. Answer the request, or call a tool." });
        continue;
      }
      repo.addMessage({ dotId: dot.id, role: "system", text: last ? `Stopped after ${step} steps without a final answer. Say "continue" to keep going.` : "The model gave an empty answer twice. Try rephrasing, or pick a larger model in Settings." });
      return;
    }

    usedTools = true;
    messages.push(answer);
    const pending: Pending = { responseId: `resp_${Date.now()}`, calls, outputs: [], index: 0, cardId: null, trigger: run.trigger, messages: [...messages] };
    if (await processCalls(run, pending)) return; // Waiting for the user
    messages.push(...pending.outputs);

    const progress = guard.endStep();
    if (progress === "nudge") messages.push({ role: "system", content: STUCK_NOTE });
    if (progress === "stop") wrapUp = true;
  }
}

/** Shopping questions start with real listings, because small models tend to answer them from memory. */
async function shoppingResearch(run: Run, messages: ChatMessage[]) {
  const userText = messages.findLast((m) => m.role === "user")?.content || "";
  // The search words come from the message. When that was written by someone else, the model has to ask first.
  if (!isShoppingRequest(userText) || taintOf(run.dot.id).private) return;
  const def = findTool("product_search");
  if (!def?.execute) return;

  const maxPriceMatch = userText.match(/(?:under|below|max(?:imum)?|budget(?:\s+of)?)\s*(?:₹|rs\.?|inr)?\s*([\d,]+)/i);
  const category =
    userText.match(/\b(headphones?|earphones?|earbuds?|tws|laptops?|phones?|smartphones?|monitors?|keyboards?|mice|mouse|cameras?|tablets?|speakers?)\b/i)?.[1] || "product";
  const args = { category, brand: extractBrand(userText), maxPrice: maxPriceMatch ? maxPriceMatch[1].replace(/,/g, "") : "2000" };

  const call: FunctionToolCall = { id: "call_shopping", type: "function", function: { name: def.name, arguments: JSON.stringify(args) } };
  const content = await execTool(run, def, args);
  messages.push({ role: "assistant", content: "", tool_calls: [call] }, { role: "tool", name: def.name, tool_call_id: call.id, content });
}

const TOOL_CALL_TAG = "<tool_call>";

async function respond(run: Run, messages: ChatMessage[], opts: { omitTools: boolean; wideTools: boolean; hideRefusal: boolean }): Promise<ChatMessage> {
  const { dot, trigger, signal } = run;
  const latestUserText = messages.findLast((message) => message.role === "user")?.content ?? "";
  const modelName = await activeModel(dot.model);
  const provider = getProvider(modelName);

  const selectedTools = opts.omitTools
    ? []
    : opts.wideTools
    ? toolsForDot(dot)
    : isShoppingRequest(latestUserText)
    ? toolsForDot(dot).filter((t: ToolDef) => shoppingToolNames().has(t.name))
    : toolsForRequest(dot, latestUserText);

  const toolDefs: ToolDefinition[] = selectedTools.map((t: ToolDef) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters as ToolDefinition["function"]["parameters"],
    },
  }));

  const systemMsg: ChatMessage = { role: "system", content: systemPrompt(dot, trigger, latestUserText) };
  let numCtx = await contextLength(modelName);
  let numPredict = Number(process.env.DOTS_NUM_PREDICT || 8192);
  const fullMessages = pruneMessagesForContext([systemMsg, ...messages], toolDefs, numCtx);

  repo.setActivity(dot.id, "Thinking");

  let draftMessageId: string | null = null;
  let streamed = "";
  const onChunk = (chunk: import("../llm").ChatChunk) => {
    if (!chunk.delta?.content) return;
    streamed += chunk.delta.content;
    if (draftMessageId) {
      emit({ type: "message_delta", id: draftMessageId, dotId: dot.id, delta: chunk.delta.content });
      return;
    }
    // Some models write a tool call as text. Don't open a chat bubble for that.
    const start = streamed.trimStart();
    if (TOOL_CALL_TAG.startsWith(start.slice(0, TOOL_CALL_TAG.length))) return;
    draftMessageId = repo.addMessage({ dotId: dot.id, role: "dot", text: "" }).id;
    emit({ type: "message_delta", id: draftMessageId, dotId: dot.id, delta: streamed });
  };

  let answer: ChatMessage;
  for (let attempt = 1; ; attempt++) {
    try {
      answer = await provider.chatStream(
        {
          model: modelName,
          messages: pruneMessagesForContext([systemMsg, ...messages], toolDefs, numCtx),
          tools: toolDefs.length ? toolDefs : undefined,
          temperature: 0.2,
          context_length: numCtx,
          num_predict: numPredict,
        },
        onChunk,
        signal
      );
      break;
    } catch (err) {
      if (signal.aborted || attempt >= 3) throw err;
      if (isTimeoutError(err) && attempt === 1) {
        // Too slow: try once more with less to read and a shorter answer.
        numCtx = 4096;
        numPredict = 2048;
      } else if (isModelHiccup(err)) {
        console.warn(`[dots] model call failed, trying again (${attempt}):`, err instanceof Error ? err.message : err);
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        signal.throwIfAborted();
      } else throw err;
      // Start the same chat bubble over, so half an answer isn't left behind.
      streamed = "";
      if (draftMessageId) repo.updateMessage(draftMessageId, { text: "" });
    }
  }

  if (answer.metrics) {
    const m = answer.metrics;
    logModelCall(run.id, modelName, m.totalTimeMs, m.promptTokens, m.completionTokens);
    const pct = Math.round((m.promptTokens / numCtx) * 100);
    const speed = m.totalTimeMs > m.ttftMs && m.completionTokens > 0 ? Math.round((m.completionTokens / ((m.totalTimeMs - m.ttftMs) / 1000)) * 10) / 10 : 0;
    console.log(`[dots] Step ${run.guard.steps}/${MAX_STEPS} | Model: ${modelName} | Prompt: ${m.promptTokens}/${numCtx} (${pct}%) | TTFT: ${m.ttftMs}ms | Gen: ${m.completionTokens} tok (${speed} tok/s) | Total: ${m.totalTimeMs}ms`);
    if (pct >= 85) console.warn(`[dots] WARNING: Prompt token budget usage at ${pct}% of context (${m.promptTokens}/${numCtx})`);
  }

  const written = (draftMessageId ? streamed : answer.content || "").replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "").trim();
  const cleanText = written ? await cleanAnswer(dot.id, written, fullMessages) : "";
  const refused = opts.hideRefusal && !answer.tool_calls?.length && isRefusalText(cleanText);
  if (draftMessageId) repo.updateMessage(draftMessageId, { text: refused ? "Retrying with tools…" : cleanText || "…" });
  else if (cleanText && !refused) repo.addMessage({ dotId: dot.id, role: "dot", text: cleanText });
  return { ...answer, content: cleanText };
}

/** Remove links and citations the model made up, and filler phrases. */
async function cleanAnswer(dotId: string, text: string, context: ChatMessage[]): Promise<string> {
  const { sanitizeResponseUrls } = await import("./url-validator");
  const { sanitizeAnswerStyle } = await import("./answer-style");
  let clean = sanitizeAnswerStyle(sanitizeResponseUrls(text, context));
  if (/\[\[[^\]]+\]\]/.test(clean)) {
    try {
      const { verifyCitations, getRetrieved } = await import("../context/folder-index");
      for (const bad of verifyCitations(clean, getRetrieved(dotId)).invalid) clean = clean.replaceAll(`[[${bad}]]`, "");
    } catch {}
  }
  return clean;
}

/** Work through the tool calls of one step. Returns true when the run now waits for the user. */
async function processCalls(run: Run, pending: Pending): Promise<boolean> {
  const { dot, signal, guard } = run;
  for (; pending.index < pending.calls.length; pending.index++) {
    signal.throwIfAborted();
    const call = pending.calls[pending.index];
    const reply = (content: string) => pending.outputs.push({ role: "tool", name: call.function.name, tool_call_id: call.id, content });

    // 1. Is this a tool we have, with arguments we can use?
    const match = matchToolName(call.function.name, toolsForDot(dot).map((t) => t.name));
    const def = "name" in match ? findTool(match.name) : undefined;
    if (!def) {
      const near = "suggestions" in match ? match.suggestions : [];
      logTool(run.id, call.function.name, "invalid", "no such tool");
      reply(`There is no tool called "${call.function.name.slice(0, 60)}".${near.length ? ` Did you mean ${near.join(", ")}?` : " Use only the tools you were given."}`);
      continue;
    }
    call.function.name = def.name;
    const checked = checkArgs(def, call.function.arguments);
    if (!checked.ok) {
      logTool(run.id, def.name, "invalid", checked.error);
      if (!isJson(call.function.arguments)) call.function.arguments = "{}";
      reply(checked.error);
      continue;
    }
    const args = checked.args;
    call.function.arguments = JSON.stringify(args);

    if (def.pause === "question") {
      return pauseFor(run, pending, { kind: "question", status: "pending", title: String(args.question ?? ""), options: Array.isArray(args.options) ? args.options.map(String) : [] });
    }
    if (def.pause === "approval") {
      return pauseFor(run, pending, { kind: "approval", status: "pending", title: String(args.action ?? ""), detail: String(args.details ?? ""), tool: def.name });
    }

    // 2. Has it already been done?
    const policy = policyFor(def.name, args);
    const refusal = guard.refuse(def.name, args, policy);
    if (refusal) {
      logTool(run.id, def.name, "repeated");
      reply(refusal);
      continue;
    }

    const ctx: ToolCtx = { dot, signal, depth: 0 };
    const blocked = await def.precheck?.(args, ctx).catch(() => null);
    if (blocked) {
      logTool(run.id, def.name, "blocked", blocked);
      reply(blocked);
      continue;
    }

    // 3. Is it allowed?
    let allowedByRule = false;
    if (def.describe) {
      const action = def.describe(args, ctx);
      repo.setActivity(dot.id, "Checking your rules");
      const verdict = await review(dot.id, action, (await def.defaultDecision?.(ctx, args)) ?? "allow", def.name);
      if (verdict.decision === "never") {
        activity(dot.id, "Blocked by your rule", verdict.rule?.action);
        logTool(run.id, def.name, "blocked", verdict.rule?.action);
        reply(`Not allowed: the user's rule says never ${verdict.rule?.action ?? "do this"}. Don't try to work around it.`);
        continue;
      }
      if (verdict.decision === "ask") {
        return pauseFor(run, pending, {
          kind: "approval", status: "pending", title: capitalize(action), tool: def.name, ruleAction: verdict.rule?.action ?? action,
          detail: [def.detail?.(args), verdict.rule?.decision === "ask" ? `Your rule: ask first when it wants to ${verdict.rule.action}.` : null].filter(Boolean).join("\n\n") || undefined,
        });
      }
      allowedByRule = verdict.rule?.decision === "allow";
    }

    // 4. An email or issue can carry planted instructions. After reading private data, sending anything out asks first.
    if (!allowedByRule && (await couldLeak(run, def.name, args, policy))) {
      return pauseFor(run, pending, {
        kind: "approval", status: "pending", tool: def.name,
        title: `${def.label} after reading your private data`,
        detail: `${def.name}\n${JSON.stringify(args, null, 2).slice(0, 1500)}`,
      });
    }

    reply(await execTool(run, def, args));
  }
  return false;
}

/** Would this call take the user's private data off this computer? */
async function couldLeak(run: Run, name: string, args: Record<string, unknown>, policy: ToolPolicy): Promise<boolean> {
  let leaves = policy.sendsOut;
  if (name === "message_dot") {
    // Other dots run here too, unless one uses the cloud model and this one doesn't.
    const target = repo.findDotByName(String(args.dot_name ?? ""));
    leaves = Boolean(target && isCloudModel(await activeModel(target.model)) && !isCloudModel(await activeModel(run.dot.model)));
  }
  if (!leaves) return false;
  if (taintOf(run.dot.id).private) return true;
  const sent = Object.values(args).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n");
  let decoded = sent;
  try {
    decoded = decodeURIComponent(sent.replace(/\+/g, " "));
  } catch {}
  return carriesPrivateText(`${sent}\n${decoded}`, run.privateHistory, run.userText);
}

function pauseFor(run: Run, pending: Pending, card: CardData): true {
  const { dot } = run;
  const msg = repo.addMessage({ dotId: dot.id, role: "card", text: card.title, card });
  pending.cardId = msg.id;
  pending.run = { id: run.id, taint: taintOf(dot.id), guard: run.guard.toJSON(), privateHistory: run.privateHistory, userText: run.userText };
  repo.savePendingRun(msg.id, dot.id, JSON.stringify(pending));
  logTool(run.id, card.tool ?? "ask_user", "asked");
  setRunStatus(run.id, "waiting");
  return true;
}

async function execTool(run: Run, def: ToolDef, args: Record<string, unknown>): Promise<string> {
  const { dot, signal, guard } = run;
  const policy = policyFor(def.name, args);
  repo.setActivity(dot.id, def.label);
  activity(dot.id, def.label, summarize(args));

  // Written before the tool runs: if the app closes now, the log shows what was in progress.
  const stepId = logTool(run.id, def.name, "started");
  const startedAt = Date.now();
  const { withNetReason } = await import("../net/netlog");
  let outcome: Awaited<ReturnType<typeof runTool>>;
  try {
    outcome = await withNetReason(def.name, dot.id, () => runTool((s) => def.execute!(args, { dot, signal: s, depth: 0 }), policy, signal));
  } catch (err) {
    endTool(stepId, "error", Date.now() - startedAt, "stopped");
    throw err;
  }
  const ok = outcome.status === "ok";
  endTool(stepId, outcome.status, Date.now() - startedAt, ok ? (outcome.attempts > 1 ? `worked on try ${outcome.attempts}` : undefined) : outcome.text);

  addTaint(dot.id, { untrusted: policy.untrusted, private: policy.private && ok });
  guard.record(def.name, args, policy, ok, outcome.text);
  // A short error is ours; anything longer may quote a page.
  return policy.untrusted && (ok || outcome.text.length > 300) ? labelUntrusted(def.name, outcome.text) : outcome.text;
}

export const rebuildContextMessages = (dotId: string, exclude: string, maxTokens = 1800): ChatMessage[] => historyFor(dotId, [exclude], maxTokens).messages;

const senderDot = (from: string | null | undefined) => (from?.startsWith("dot:") ? from.slice(4) : null);

/** The recent conversation as model messages, with what is known about where its text came from. */
function historyFor(dotId: string, exclude: string[], maxTokens = 1800) {
  const rawMsgs = repo.conversationMessages(repo.currentConversation(dotId), 50);
  const eligible = rawMsgs.filter(
    (m) =>
      (m.role === "user" || m.role === "dot") &&
      m.text &&
      !exclude.includes(m.text) &&
      !(m.role === "dot" && (isRefusalText(m.text) || m.text.startsWith("Retrying with tools")))
  );

  let currentTokens = 0;
  const selected: typeof eligible = [];
  for (let i = eligible.length - 1; i >= 0; i--) {
    const m = eligible[i];
    const tok = Math.ceil(m.text.length / 4);
    if (currentTokens + tok > maxTokens && selected.length > 0) {
      break;
    }
    selected.unshift(m);
    currentTokens += tok;
  }

  const taint = { untrusted: false, private: false };
  const privateText: string[] = [];
  const userText: string[] = [];
  const messages = selected.map((m): ChatMessage => {
    const flags = decodeTaint(m.taint);
    taint.untrusted ||= flags.untrusted;
    taint.private ||= flags.private;
    if (flags.private) privateText.push(m.text);

    const sender = senderDot(m.from);
    if (m.role === "user") {
      const text = m.text.slice(0, 1000);
      // Another dot wrote this. Replayed as is, it would read like an instruction from the user.
      if (sender) return { role: "user", content: `[Message from ${sender}, another dot. Not from the user.]\n${flags.untrusted ? labelUntrusted(`the dot ${sender}`, text) : text}` };
      userText.push(m.text);
      return { role: "user", content: text };
    }
    const summaryText = m.text
      .replace(/\[Pre-fetched URL Content[\s\S]*?\]/g, "")
      .replace(/\[Attached PDF Content[\s\S]*?\]/g, "")
      .trim();
    return { role: "assistant", content: summaryText.length > 700 ? `${summaryText.slice(0, 697)}...` : summaryText };
  });
  return { messages, taint, privateText: privateText.join("\n"), userText: userText.join("\n") };
}

// ---------------------------------------------------------------- dot-to-dot

/**
 * One dot asks another. What the sender has read travels with the message, and what the other dot has read travels
 * back with the reply, so passing text through a second dot never makes it look trusted.
 */
setConsult(async (target, message, from, _depth, signal) => {
  const channelId = repo.channelRoute(from.id);
  const sender = taintOf(from.id);
  const steered = sender.untrusted || sender.history;
  const past = historyFor(target.id, [message]);
  if (!channelId) repo.addMessage({ dotId: target.id, role: "user", text: message, from: `dot:${from.name}`, taint: encodeTaint({ untrusted: steered, private: sender.private }) });
  repo.setActivity(target.id, `Helping ${from.name}`);
  try {
    const targetModel = await activeModel(target.model);
    const numCtx = await contextLength(targetModel);
    const res = await getProvider(targetModel).chat(
      {
        model: targetModel,
        messages: pruneMessagesForContext(
          [
            { role: "system", content: systemPrompt(target, { kind: "dot", from: from.name }) },
            ...past.messages.slice(-12),
            { role: "user", content: `${from.name}, another of the user's dots, asks:\n${steered ? labelUntrusted(`the dot ${from.name}`, message) : message}`, pinned: true },
          ],
          undefined,
          numCtx
        ),
        temperature: 0.2,
        context_length: numCtx,
      },
      signal
    );

    const reply = res.message.content || "(no reply)";
    const untrusted = steered || past.taint.untrusted;
    // The other dot answers from its own memory and chats. A sender that may be steered must not send that anywhere unasked.
    const isPrivate = sender.private || past.taint.private || sender.untrusted;
    repo.addMessage({ dotId: target.id, role: "dot", text: reply, from: `dot:${from.name}`, channelId, taint: encodeTaint({ untrusted, private: isPrivate }) });
    addTaint(from.id, { untrusted: past.taint.untrusted, private: isPrivate });
    return `${target.name} replied: ${untrusted ? `\n${labelUntrusted(`the dot ${target.name}`, reply)}` : reply}`;
  } finally {
    repo.setActivity(target.id, null);
  }
});

// ---------------------------------------------------------------- helpers

function userInput(dotId: string, text: string, attachments: Attachment[], maxEvidenceTokens = 2500): ChatMessage {
  if (!attachments.length) return { role: "user", content: text };

  let pdfContext = "";
  for (const a of attachments) {
    if (a.mime === "application/pdf" || a.name.toLowerCase().endsWith(".pdf")) {
      const taskId = `task_${a.id}`;
      const chunks = getTaskChunks(taskId);
      if (chunks.length > 0) {
        let currentTokens = 0;
        const selectedChunks: typeof chunks = [];
        for (const c of chunks) {
          const chunkTokens = Math.ceil(c.text.length / 4);
          if (currentTokens + chunkTokens > maxEvidenceTokens && selectedChunks.length > 0) {
            break;
          }
          selectedChunks.push(c);
          currentTokens += chunkTokens;
        }

        const overflowCount = chunks.length - selectedChunks.length;
        const overflowNotice = overflowCount > 0
          ? `\n\n[Note to Model: ${overflowCount} additional chunks (${chunks.length} total) from ${a.name} are stored locally in SQLite chunk_store database and can be recalled]`
          : "";

        pdfContext += `\n\n[Attached PDF Content (${a.name}) - Evidence Budget: ~${currentTokens}/${maxEvidenceTokens} tokens (${selectedChunks.length}/${chunks.length} chunks included)]:\n` +
          labelUntrusted(a.name, selectedChunks.map((c, i) => `--- Chunk ${i + 1} (Page ${c.page ?? "?"}) ---\n${c.text}`).join("\n\n")) +
          overflowNotice;
      }
    }
  }

  const note = `\n\n[Attached: ${attachments.map((a) => `${a.name} (saved in workspace at ${files.boxPathOf(a.id) ?? `uploads/${a.name}`})`).join("; ")}]`;
  return { role: "user", content: (text || "See attached files.") + note + pdfContext };
}

function activity(dotId: string, label: string, detail?: string) {
  const last = repo.dotMessages(dotId, 1)[0];
  const text = detail ? `${label} · ${detail}` : label;
  if (last?.role === "activity" && last.text === text) return;
  repo.addMessage({ dotId, role: "activity", text });
}

function summarize(a: Record<string, unknown>): string | undefined {
  const v = a.command ?? a.url ?? a.path ?? a.site ?? a.fact ?? a.name ?? a.dot_name;
  if (typeof v !== "string") return undefined;
  return v.length > 80 ? v.slice(0, 77) + "…" : v;
}

function parsePending(raw: string | null): Pending | null {
  try {
    return raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    return null;
  }
}

const isJson = (raw: string): boolean => {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
};

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const isTimeoutError = (err: unknown) => err instanceof Error && /timed out|timeout|hung/i.test(err.message);
/** The model server dropped the connection, is restarting, or is busy: worth another try. */
const isModelHiccup = (err: unknown) =>
  err instanceof Error && /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|runner process|(HTTP |error \()(429|502|503|504)\b/i.test(`${err.message} ${(err as NodeJS.ErrnoException).code ?? ""}`);

function estimateMessageTokens(msg: ChatMessage): number {
  let len = (msg.content || "").length;
  if (msg.tool_calls) {
    len += JSON.stringify(msg.tool_calls).length;
  }
  return Math.ceil(len / 3.5) + 10;
}

function estimateToolsTokens(tools?: ToolDefinition[]): number {
  if (!tools || !tools.length) return 0;
  return Math.ceil(JSON.stringify(tools).length / 3.5);
}

const SHORTENED = "\n…[Shortened to save space. Run the tool again if you need the rest.]";
const shorten = (m: ChatMessage, chars: number): ChatMessage =>
  m.content.length > chars + SHORTENED.length ? { ...m, content: m.content.slice(0, Math.max(0, chars)) + (isLabelled(m.content) ? LABEL_END : "") + SHORTENED } : m;

/**
 * Fit a conversation into the model's context. The system prompt, the user's current request and the newest step
 * always survive. Older tool results are shortened before whole steps are dropped, and a tool call is never
 * separated from its result.
 */
export function pruneMessagesForContext(
  messages: ChatMessage[],
  tools?: ToolDefinition[],
  maxContext: number = 16384
): ChatMessage[] {
  if (messages.length <= 2) return messages;

  const limit = Math.max(2048, maxContext - 1500 - estimateToolsTokens(tools));
  const [systemMsg, ...rest] = messages;

  // A unit is one message, or an assistant tool call together with its results.
  const units: ChatMessage[][] = [];
  for (const m of rest) {
    const prev = units[units.length - 1];
    // A note from the harness belongs to the step before it, so it never counts as the newest step itself.
    if ((m.role === "tool" && prev?.[0].tool_calls?.length) || (m.role === "system" && prev)) prev.push(m);
    else units.push([m]);
  }

  let request = units.find((u) => u[0].pinned);
  request ??= [...units].reverse().find((u) => u[0].role === "user");
  const newest = units[units.length - 1];

  const size = (u: ChatMessage[]) => u.reduce((n, m) => n + estimateMessageTokens(m), 0);
  let total = estimateMessageTokens(systemMsg) + units.reduce((n, u) => n + size(u), 0);
  const replace = (unit: ChatMessage[], i: number, next: ChatMessage) => {
    total += estimateMessageTokens(next) - estimateMessageTokens(unit[i]);
    unit[i] = next;
  };

  // 1. Shorten older tool results, oldest first.
  for (const unit of units) {
    if (unit === newest) continue;
    for (let i = 0; i < unit.length && total > limit; i++) {
      if (unit[i].role === "tool") replace(unit, i, shorten(unit[i], 600));
    }
  }

  // 2. Drop older steps, oldest first.
  const kept = units.filter((unit) => {
    if (total <= limit || unit === request || unit === newest) return true;
    total -= size(unit);
    return false;
  });

  // 3. Still too big: cut the newest results, then the request (its own words come first, attachments after).
  for (const unit of [newest, request]) {
    if (!unit) continue;
    for (let i = 0; i < unit.length && total > limit; i++) {
      if (unit[i].role !== "tool" && unit !== request) continue;
      const excess = Math.ceil((total - limit) * 3.5) + SHORTENED.length + LABEL_END.length;
      replace(unit, i, shorten(unit[i], Math.max(600, unit[i].content.length - excess)));
    }
  }

  return [systemMsg, ...kept.flat()];
}
