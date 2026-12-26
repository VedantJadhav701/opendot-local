import "server-only";
import { db, id } from "../db";

/**
 * What each run did, step by step: enough to see why it went wrong, and to notice a run that the app was closed on.
 * Arguments and results are not stored here (they can be private); only names, outcomes, times and token counts.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, conversation_id TEXT, source TEXT NOT NULL,
  status TEXT NOT NULL,             -- running | waiting | done | failed | stopped | interrupted
  model TEXT, model_calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
  error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_started ON runs(started_at);
CREATE TABLE IF NOT EXISTS run_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
  kind TEXT NOT NULL,               -- model | tool
  name TEXT NOT NULL,
  status TEXT NOT NULL,             -- started | ok | error | timeout | invalid | repeated | blocked | asked
  ms INTEGER, note TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS run_steps_run ON run_steps(run_id, id);
`;

const KEEP_RUNS = 500;

const g = globalThis as unknown as { __dotsRunLogReady?: ReturnType<typeof db> };
function conn() {
  const c = db();
  if (g.__dotsRunLogReady !== c) {
    c.exec(SCHEMA);
    g.__dotsRunLogReady = c;
  }
  return c;
}

/** The log is a record, not a dependency: a full disk or locked file must not break the run itself. */
function quietly<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    console.warn("[dots] run log:", err);
    return fallback;
  }
}

export type RunStatus = "running" | "waiting" | "done" | "failed" | "stopped" | "interrupted";
export type StepStatus = "started" | "ok" | "error" | "timeout" | "invalid" | "repeated" | "blocked" | "asked";
export type RunRow = {
  id: string; dotId: string; conversationId: string | null; source: string; status: RunStatus; model: string | null;
  modelCalls: number; promptTokens: number; completionTokens: number; error: string | null; startedAt: number; finishedAt: number | null;
};
export type StepRow = { kind: "model" | "tool"; name: string; status: StepStatus; ms: number | null; note: string | null; at: number };

export function startRun(dotId: string, conversationId: string | null, source: string): string {
  const runId = id("run");
  quietly(() => {
    const c = conn();
    c.prepare("INSERT INTO runs (id, dot_id, conversation_id, source, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)").run(runId, dotId, conversationId, source, Date.now());
    const old = c.prepare("SELECT id FROM runs WHERE status NOT IN ('running', 'waiting') ORDER BY started_at DESC LIMIT -1 OFFSET ?").all(KEEP_RUNS) as { id: string }[];
    for (const r of old) {
      c.prepare("DELETE FROM run_steps WHERE run_id = ?").run(r.id);
      c.prepare("DELETE FROM runs WHERE id = ?").run(r.id);
    }
  }, undefined);
  return runId;
}

export function setRunStatus(runId: string, status: RunStatus, error?: string): void {
  const over = status !== "running" && status !== "waiting";
  quietly(() => void conn().prepare("UPDATE runs SET status = ?, error = COALESCE(?, error), finished_at = ? WHERE id = ?").run(status, error?.slice(0, 300) ?? null, over ? Date.now() : null, runId), undefined);
}

/** Finish a run that is still marked as running. A run waiting for approval stays as it is. */
export function finishRun(runId: string, status: "done" | "failed" | "stopped", error?: string): void {
  if (getRun(runId)?.status === "running") setRunStatus(runId, status, error);
}

export function logModelCall(runId: string, model: string, ms: number, promptTokens: number, completionTokens: number): void {
  quietly(() => {
    conn().prepare("UPDATE runs SET model = ?, model_calls = model_calls + 1, prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ? WHERE id = ?").run(model, promptTokens, completionTokens, runId);
    conn().prepare("INSERT INTO run_steps (run_id, kind, name, status, ms, note, at) VALUES (?, 'model', ?, 'ok', ?, ?, ?)").run(runId, model, ms, `${promptTokens} in, ${completionTokens} out`, Date.now());
  }, undefined);
}

export function logTool(runId: string, name: string, status: StepStatus, note?: string): number {
  return quietly(() => Number(conn().prepare("INSERT INTO run_steps (run_id, kind, name, status, note, at) VALUES (?, 'tool', ?, ?, ?, ?)").run(runId, name.slice(0, 80), status, note?.slice(0, 200) ?? null, Date.now()).lastInsertRowid), 0);
}

export function endTool(stepId: number, status: StepStatus, ms: number, note?: string): void {
  quietly(() => void conn().prepare("UPDATE run_steps SET status = ?, ms = ?, note = ? WHERE id = ?").run(status, ms, note?.slice(0, 200) ?? null, stepId), undefined);
}

const toRun = (r: Record<string, unknown>): RunRow => ({
  id: r.id as string, dotId: r.dot_id as string, conversationId: (r.conversation_id as string) ?? null, source: r.source as string, status: r.status as RunStatus,
  model: (r.model as string) ?? null, modelCalls: r.model_calls as number, promptTokens: r.prompt_tokens as number, completionTokens: r.completion_tokens as number,
  error: (r.error as string) ?? null, startedAt: r.started_at as number, finishedAt: (r.finished_at as number) ?? null,
});

export const getRun = (runId: string): RunRow | null =>
  quietly(() => {
    const r = conn().prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    return r ? toRun(r) : null;
  }, null);

export const listRuns = (limit = 30, dotId?: string): RunRow[] =>
  quietly(() => (dotId
    ? conn().prepare("SELECT * FROM runs WHERE dot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(dotId, limit)
    : conn().prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit)
  ).map(toRun), []);

export const listSteps = (runId: string): StepRow[] =>
  quietly(() => conn().prepare("SELECT kind, name, status, ms, note, at FROM run_steps WHERE run_id = ? ORDER BY id").all(runId) as unknown as StepRow[], []);

/** Runs that were still going when the app was closed, with the tool they were in the middle of. Marks them as interrupted. */
export function takeInterrupted(gone: (dotId: string) => boolean): { run: RunRow; during: string | null }[] {
  return quietly(() => {
    const rows = conn().prepare("SELECT * FROM runs WHERE status = 'running'").all().map(toRun).filter((r) => gone(r.dotId));
    return rows.map((run) => {
      const open = conn().prepare("SELECT name FROM run_steps WHERE run_id = ? AND status = 'started' ORDER BY id DESC LIMIT 1").get(run.id) as { name: string } | undefined;
      setRunStatus(run.id, "interrupted");
      return { run, during: open?.name ?? null };
    });
  }, []);
}

export function deleteRunsOf(where: { dotId: string } | { conversationId: string }): void {
  const [col, value] = "dotId" in where ? ["dot_id", where.dotId] : ["conversation_id", where.conversationId];
  quietly(() => {
    conn().prepare(`DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE ${col} = ?)`).run(value);
    conn().prepare(`DELETE FROM runs WHERE ${col} = ?`).run(value);
  }, undefined);
}
