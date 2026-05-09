import { Database } from "bun:sqlite";
import { join } from "path";
import type { Ticket } from "./schema";

export function openDb(ticketsDir: string): Database {
  const db = new Database(join(ticketsDir, "tickets.db"));
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      file_path TEXT,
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
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id TEXT,
      author TEXT,
      body TEXT,
      created_at TEXT,
      FOREIGN KEY(ticket_id) REFERENCES tickets(id)
    );
  `);
  return db;
}

export function upsertTicket(db: Database, t: Ticket, filePath = ""): void {
  db.run(
    `INSERT OR REPLACE INTO tickets
      (id,file_path,title,type,status,severity,priority,component,labels,reporter,assignee,
       reproducible,repro_rate,environment,affected_version,date_observed,
       screenshot,logfile,description,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      t.id, filePath, t.title, t.type, t.status, t.severity, t.priority, t.component,
      t.labels.join(","), t.reporter, t.assignee,
      t.reproducible ? 1 : 0, t.repro_rate, t.environment, t.affected_version,
      t.date_observed, t.screenshot, t.logfile, t.description,
      t.created_at, t.updated_at,
    ]
  );

  db.run("DELETE FROM comments WHERE ticket_id = ?", [t.id]);
  for (const c of t.comments) {
    db.run(
      "INSERT INTO comments (ticket_id, author, body, created_at) VALUES (?,?,?,?)",
      [t.id, c.author, c.body, c.created_at]
    );
  }
}
