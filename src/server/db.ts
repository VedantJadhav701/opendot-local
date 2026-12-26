import "server-only";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

// The desktop app points this at its Application Support folder; in development it's .data/ in the project.
export const DATA_DIR = process.env.DOTS_DATA_DIR || path.join(/* turbopackIgnore: true */ process.cwd(), ".data");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
  look TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'idle', local_access INTEGER NOT NULL DEFAULT 0,
  thread TEXT, pending TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', title TEXT,
  card TEXT, source TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_dot ON messages(dot_id, created_at);
CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, dot_id TEXT, action TEXT NOT NULL, decision TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, name TEXT NOT NULL, instruction TEXT NOT NULL, schedule TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', slug TEXT NOT NULL, toolkit TEXT NOT NULL,
  name TEXT NOT NULL, config TEXT NOT NULL, instruction TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  last_fired_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  source TEXT NOT NULL, box_path TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL, lead_id TEXT NOT NULL, members TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'chat', ref TEXT,
  thread TEXT, pending TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS conversations_dot ON conversations(dot_id, updated_at);
-- A run waiting for the user, one row per approval or question card.
CREATE TABLE IF NOT EXISTS pending_runs (card_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, conversation_id TEXT, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passwords (id TEXT PRIMARY KEY, site TEXT NOT NULL, username TEXT NOT NULL, secret TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_queue (
  id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, conversation_id TEXT, status TEXT NOT NULL DEFAULT 'queued',
  priority INTEGER NOT NULL DEFAULT 0, request TEXT NOT NULL, plan TEXT, current_step INTEGER NOT NULL DEFAULT 0,
  selected_model TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_task_queue_status ON task_queue(status, priority DESC, created_at ASC);
-- Same as in context/db.ts. Created here too, because the folder index reads it before anything else may have.
CREATE TABLE IF NOT EXISTS chunk_store (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, dot_id TEXT NOT NULL, source TEXT, page INTEGER, position INTEGER,
  text TEXT NOT NULL, content_hash TEXT NOT NULL, embedding BLOB, status TEXT DEFAULT 'pending', label TEXT,
  subquestion INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunk_task ON chunk_store(task_id, status);
CREATE INDEX IF NOT EXISTS idx_chunk_hash ON chunk_store(content_hash);
`;

const g = globalThis as unknown as { __dotsDb?: DatabaseSync };

export function db(): DatabaseSync {
  if (!g.__dotsDb) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const conn = new DatabaseSync(path.join(DATA_DIR, "dots.db"));
    conn.exec("PRAGMA journal_mode = WAL;");
    conn.exec(SCHEMA);
    migrate(conn);
    g.__dotsDb = conn;
  }
  return g.__dotsDb;
}

/** Migrations for databases created by earlier versions. */
function migrate(conn: DatabaseSync) {
  // Earlier versions reached apps and triggers through a third-party broker. Drop its credentials, and switch
  // off what depended on it.
  conn.exec("DELETE FROM settings WHERE key LIKE 'composio%'");
  if (conn.prepare("PRAGMA table_info(triggers)").all().some((c) => (c as { name: string }).name === "composio_id")) {
    conn.exec("ALTER TABLE triggers RENAME COLUMN composio_id TO cursor");
    conn.prepare("UPDATE triggers SET enabled = 0, cursor = '', last_error = ?").run("Made with an older version. Delete it and create it again.");
  }
  const cols = conn.prepare("PRAGMA table_info(dots)").all().map((c) => (c as { name: string }).name);
  if (!cols.includes("model")) conn.exec("ALTER TABLE dots ADD COLUMN model TEXT");
  if (!cols.includes("box_id")) conn.exec("ALTER TABLE dots ADD COLUMN box_id TEXT");
  if (msgColsHaveCard(conn)) conn.exec("UPDATE messages SET card = json_set(card, '$.status', 'expired') WHERE role = 'card' AND json_extract(card, '$.kind') = 'connect' AND json_extract(card, '$.status') = 'pending'");
  const convCols = conn.prepare("PRAGMA table_info(conversations)").all().map((c) => (c as { name: string }).name);
  // Model-facing history for providers that don't keep conversation state (OpenRouter).
  if (convCols.length && !convCols.includes("history")) conn.exec("ALTER TABLE conversations ADD COLUMN history TEXT");
  const msgCols = conn.prepare("PRAGMA table_info(messages)").all().map((c) => (c as { name: string }).name);
  // Whether the text was written after reading someone else's text ("u") or the user's private accounts ("p").
  if (!msgCols.includes("taint")) conn.exec("ALTER TABLE messages ADD COLUMN taint TEXT");
  if (!msgCols.includes("attachments")) conn.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
  if (!msgCols.includes("channel_id")) conn.exec("ALTER TABLE messages ADD COLUMN channel_id TEXT");
  if (!msgCols.includes("conversation_id")) {
    conn.exec("ALTER TABLE messages ADD COLUMN conversation_id TEXT");
    // Each dot's existing single chat becomes its first conversation (keeping its model thread).
    const dots = conn.prepare("SELECT id, thread, pending FROM dots").all() as { id: string; thread: string | null; pending: string | null }[];
    for (const d of dots) {
      const span = conn
        .prepare("SELECT MIN(created_at) a, MAX(created_at) b, COUNT(*) n FROM messages WHERE dot_id = ? AND channel_id IS NULL")
        .get(d.id) as { a: number | null; b: number | null; n: number };
      if (!span.n) continue;
      const convId = `conv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      conn.prepare("INSERT INTO conversations (id, dot_id, title, thread, pending, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(convId, d.id, "First chat", d.thread, d.pending, span.a, span.b);
      conn.prepare("UPDATE messages SET conversation_id = ? WHERE dot_id = ? AND channel_id IS NULL").run(convId, d.id);
    }
  }
}

const msgColsHaveCard = (conn: DatabaseSync) => conn.prepare("PRAGMA table_info(messages)").all().some((c) => (c as { name: string }).name === "card");

export function getSetting(key: string): string | null {
  const r = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

export function setSetting(key: string, value: string | null) {
  if (value === null) db().prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
