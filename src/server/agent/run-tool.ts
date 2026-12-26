import "server-only";
import type { ToolPolicy } from "./tool-policy";

export type ToolOutcome = { status: "ok" | "error" | "timeout"; text: string; attempts: number };

export const MAX_TOOL_OUTPUT = 24_000;

/** A hiccup that often goes away: a dropped connection, a busy server. */
export const isTransient = (message: string): boolean =>
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network (error|changed)|ERR_(NETWORK_CHANGED|CONNECTION_RESET|TIMED_OUT|EMPTY_RESPONSE)|\b(HTTP|status|error)[ (:]*(429|502|503|504)\b/i.test(message);

/** Several tools report a problem as ordinary text instead of throwing. */
const reportsFailure = (text: string) => /^(Error\b|Download error:|Search unavailable:|Blocked:|No such file:)/.test(text);

/** Keep the start and the end: conclusions, totals and error messages are usually at the end. */
export function capOutput(text: string, max = MAX_TOOL_OUTPUT): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.75);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} characters left out here]…\n${text.slice(-tail)}`;
}

class ToolTimeout extends Error {}

/** Run one attempt. The tool gets a signal that ends with the run or the time limit, and is not waited for after that. */
async function attempt(execute: (signal: AbortSignal) => Promise<string>, timeoutMs: number, run: AbortSignal): Promise<string> {
  run.throwIfAborted();
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new ToolTimeout()), timeoutMs);
  const signal = AbortSignal.any([run, limit.signal]);
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const text = await Promise.race([execute(signal), aborted]);
    return typeof text === "string" ? text : String(text ?? "");
  } catch (err) {
    // A tool that notices the signal first throws its own AbortError.
    if (limit.signal.aborted && !run.aborted) throw limit.signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function runTool(
  execute: (signal: AbortSignal) => Promise<string>,
  policy: Pick<ToolPolicy, "timeoutMs" | "retry" | "changes">,
  run: AbortSignal,
  retryDelayMs = 800,
): Promise<ToolOutcome> {
  const maxAttempts = policy.retry ? 2 : 1;
  for (let attempts = 1; ; attempts++) {
    let outcome: ToolOutcome;
    try {
      const text = await attempt(execute, policy.timeoutMs, run);
      run.throwIfAborted();
      outcome = { status: reportsFailure(text) ? "error" : "ok", text: capOutput(text) || "(no output)", attempts };
    } catch (err) {
      if (run.aborted) throw err;
      if (err instanceof ToolTimeout) {
        const after = policy.changes ? " It may still have taken effect, so check before trying again." : "";
        return { status: "timeout", text: `Error: no answer after ${Math.round(policy.timeoutMs / 1000)} seconds, so it was stopped.${after}`, attempts };
      }
      outcome = { status: "error", text: `Error: ${capOutput(err instanceof Error ? err.message : String(err), 2000)}`, attempts };
    }
    if (outcome.status === "ok" || attempts >= maxAttempts || !isTransient(outcome.text.slice(0, 500))) return outcome;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
}
