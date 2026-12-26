import "server-only";
import type { ToolPolicy } from "./tool-policy";

type Seen = { version: number; ok: boolean; count: number; refused: number; denied?: boolean };
export type GuardState = { seen: Record<string, Seen>; version: number; idle: number; steps: number };

const MAX_SAME_CALL = 5;
const NUDGE_AFTER = 3;
const STOP_AFTER = 5;

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
  : v;

/**
 * Keeps one run from going in circles. It knows which calls already ran, whether anything has changed since, and how
 * long the run has gone without getting anywhere. It is saved with an approval, so it survives a wait or a restart.
 */
export class RunGuard {
  private state: GuardState;
  /** Full results, so a repeated read can be answered without running it again. Not saved. */
  private results = new Map<string, string>();
  private useful = false;

  constructor(saved?: GuardState | null) {
    this.state = saved ?? { seen: {}, version: 0, idle: 0, steps: 0 };
  }

  toJSON(): GuardState {
    return this.state;
  }

  static key = (name: string, args: Record<string, unknown>) => `${name}:${JSON.stringify(sorted(args))}`;

  get steps() {
    return this.state.steps;
  }

  /** Returns what to tell the model instead of running the call, or null to run it. */
  refuse(name: string, args: Record<string, unknown>, policy: ToolPolicy): string | null {
    const key = RunGuard.key(name, args);
    const seen = this.state.seen[key];
    if (!seen) return null;

    if (seen.denied) return `The user already said no to this. Don't try it again; continue without it or ask what they'd prefer.`;
    if (policy.once && seen.ok) return `Already done: ${name} ran with exactly these arguments and worked. It was not run a second time.`;
    if (seen.count >= MAX_SAME_CALL) return `${name} has now run ${seen.count} times with these arguments. Do something different, or answer with what you have.`;
    if (!seen.ok) return seen.count >= 2 ? `${name} failed twice with these arguments. Change the arguments, use another tool, or tell the user what failed.` : null;
    // Something changed since (a click, a new page, a saved file), so the same call can give a new result.
    if (policy.repeats || seen.version !== this.state.version) return null;

    seen.refused++;
    const stored = this.results.get(key);
    if (seen.refused === 1 || !stored) return `Already ran ${name} with these arguments and nothing has changed since. Use the result above, do something different, or give your answer.`;
    return `Nothing has changed since you last ran this. The same result again:\n${stored}`;
  }

  record(name: string, args: Record<string, unknown>, policy: ToolPolicy, ok: boolean, result: string): void {
    const key = RunGuard.key(name, args);
    if (policy.changes && ok) this.state.version++;
    this.state.seen[key] = { version: this.state.version, ok, count: (this.state.seen[key]?.count ?? 0) + 1, refused: 0 };
    if (ok) {
      this.useful = true;
      this.results.set(key, result);
    }
  }

  deny(name: string, args: Record<string, unknown>): void {
    this.state.seen[RunGuard.key(name, args)] = { version: this.state.version, ok: false, count: 0, refused: 0, denied: true };
  }

  /** The user answered or approved something: that is progress. */
  progressed(): void {
    this.useful = true;
  }

  /** Call after each step that used tools. "nudge" = try something else, "stop" = answer now, without tools. */
  endStep(): "ok" | "nudge" | "stop" {
    this.state.idle = this.useful ? 0 : this.state.idle + 1;
    this.useful = false;
    if (this.state.idle >= STOP_AFTER) return "stop";
    return this.state.idle === NUDGE_AFTER ? "nudge" : "ok";
  }

  countStep(): number {
    return ++this.state.steps;
  }
}
