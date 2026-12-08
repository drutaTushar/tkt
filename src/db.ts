import { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { join } from "path";
import type { Ticket } from "./schema";

/**
 * The DB is a disposable index. Any schema change bumps this number; an index
 * built by another version is dropped and rebuilt from the markdown files
 * (and gets a new epoch, which invalidates change-feed cursors).
 */
const SCHEMA_VERSION = 2;

const DDL = `
  CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    title TEXT,
    type TEXT,
    status TEXT,
    severity TEXT,
    priority TEXT,
    component TEXT,
    labels TEXT,
    reporter TEXT,
    assignee TEXT,
    reproducible INTEGER,
    repro_rate REAL,
    environment TEXT,
    affected_version TEXT,
    date_observed TEXT,
    screenshot TEXT,
    logfile TEXT,
    description TEXT,
    created_at TEXT,
    updated_at TEXT,
    rev INTEGER,
    file_mtime REAL,
    file_size INTEGER
  );
  CREATE INDEX tickets_file ON tickets(file_path);
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT,
    author TEXT,
    body TEXT,
    created_at TEXT,
    FOREIGN KEY(ticket_id) REFERENCES tickets(id)
  );
  CREATE INDEX comments_ticket ON comments(ticket_id);
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    rev INTEGER,
    actor TEXT,
    op TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX events_ticket ON events(ticket_id, seq);
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`;

export function openDb(ticketsDir: string): Database {
  const db = new Database(join(ticketsDir, "tickets.db"));
  // busy_timeout first: every later statement may contend with other tkt processes.
  db.exec("PRAGMA busy_timeout = 15000;");
  // Switching a fresh file to WAL can fail with SQLITE_BUSY without consulting the
  // busy handler (several processes racing on a cold start), so retry by hand.
  retryBusy(() => {
    const mode = (db.query("PRAGMA journal_mode").get() as any).journal_mode;
    if (mode !== "wal") db.exec("PRAGMA journal_mode = WAL;");
  });
  db.exec("PRAGMA synchronous = NORMAL;");

  if (userVersion(db) !== SCHEMA_VERSION) {
    db.transaction(() => {
      if (userVersion(db) === SCHEMA_VERSION) return; // another process migrated first
      db.exec(`
        DROP TABLE IF EXISTS comments; DROP TABLE IF EXISTS tickets;
        DROP TABLE IF EXISTS events;   DROP TABLE IF EXISTS meta;
      `);
      db.exec(DDL);
      db.run("INSERT INTO meta(key, value) VALUES ('epoch', ?)", [randomBytes(4).toString("hex")]);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate();
  }
  return db;
}

function retryBusy(fn: () => void, timeoutMs = 15000): void {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 200)) {
    try { return fn(); } catch (e: any) {
      if (!/SQLITE_BUSY|database is locked/i.test(`${e?.code} ${e?.message}`) || Date.now() > deadline) throw e;
      Bun.sleepSync(delay + Math.random() * delay);
    }
  }
}

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as any).user_version;
}

export function getMeta(db: Database, key: string): string | undefined {
  return (db.query("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value;
}

export function setMeta(db: Database, key: string, value: string): void {
  db.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", [key, value]);
}

/** Must be called inside a write transaction. */
export function upsertTicket(
  db: Database, t: Ticket, filePath: string, stat: { mtimeMs: number; size: number },
): void {
  db.run(
    `INSERT OR REPLACE INTO tickets
      (id,file_path,title,type,status,severity,priority,component,labels,reporter,assignee,
       reproducible,repro_rate,environment,affected_version,date_observed,
       screenshot,logfile,description,created_at,updated_at,rev,file_mtime,file_size)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      t.id, filePath, t.title, t.type, t.status, t.severity, t.priority, t.component,
      t.labels.join(","), t.reporter, t.assignee,
      t.reproducible ? 1 : 0, t.repro_rate, t.environment, t.affected_version,
      t.date_observed, t.screenshot, t.logfile, t.description,
      t.created_at, t.updated_at, t.rev, stat.mtimeMs, stat.size,
    ],
  );

  db.run("DELETE FROM comments WHERE ticket_id = ?", [t.id]);
  const ins = db.prepare("INSERT INTO comments (ticket_id, author, body, created_at) VALUES (?,?,?,?)");
  for (const c of t.comments) ins.run(t.id, c.author, c.body, c.created_at);
}

/** Must be called inside a write transaction. */
export function removeTicketByPath(db: Database, filePath: string): string | undefined {
  const row = db.query("SELECT id FROM tickets WHERE file_path = ?").get(filePath) as any;
  if (!row) return undefined;
  db.run("DELETE FROM comments WHERE ticket_id = ?", [row.id]);
  db.run("DELETE FROM tickets WHERE id = ?", [row.id]);
  return row.id;
}

export interface EventRow {
  seq: number;
  at: string;
  ticket_id: string;
  rev: number | null;
  actor: string | null;
  op: string;
  data: any;
}

/** Must be called inside a write transaction. */
export function addEvent(
  db: Database, e: { ticket_id: string; rev: number | null; actor: string | null; op: string; data?: unknown },
): void {
  db.run(
    "INSERT INTO events (at, ticket_id, rev, actor, op, data) VALUES (?,?,?,?,?,?)",
    [new Date().toISOString(), e.ticket_id, e.rev, e.actor, e.op, e.data === undefined ? null : JSON.stringify(e.data)],
  );
}

export function decodeEvent(r: any): EventRow {
  return { ...r, data: r.data ? JSON.parse(r.data) : null };
}
