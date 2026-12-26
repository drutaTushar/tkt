import { Database } from "bun:sqlite";
import type { Scope } from "./ledger/ledger";
import { readPins } from "./pins";
import { fieldOf, Tickets } from "./tickets";

// `query` and `report` run against an in-memory SQLite database built from
// the chosen view on every run (docs/tkt-v2-spec.md §7): read-only by
// construction, never stale, no file to keep in sync. Column names follow v1
// so existing templates and queries keep working. `statuses` is the config's
// list in order, with done = 1 for workflow.done: reports use it instead of
// naming statuses. `pins` are the pinned tickets of every list (tkt pins).

export const SNAPSHOT_DDL = `
CREATE TABLE tickets (
  id TEXT PRIMARY KEY, title TEXT, type TEXT, status TEXT, severity TEXT, priority TEXT, component TEXT,
  labels TEXT, depends_on TEXT, reporter TEXT, assignee TEXT, reproducible INTEGER, repro_rate REAL,
  environment TEXT, affected_version TEXT, date_observed TEXT, screenshot TEXT, logfile TEXT,
  description TEXT, created_at TEXT, updated_at TEXT, rev INTEGER,
  conflicts TEXT, branches TEXT, unmerged INTEGER
);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY, ticket_id TEXT, author TEXT, body TEXT, created_at TEXT, event TEXT
);
CREATE TABLE events (
  event TEXT PRIMARY KEY, ticket_id TEXT, at TEXT, actor TEXT, op TEXT,
  sets TEXT, adds TEXT, removes TEXT, body TEXT, body_is TEXT, branches TEXT
);
CREATE TABLE statuses (
  name TEXT PRIMARY KEY, position INTEGER, done INTEGER
);
CREATE TABLE pins (
  list TEXT, ticket_id TEXT, note TEXT, pinned_by TEXT, pinned_at TEXT, PRIMARY KEY (list, ticket_id)
);
CREATE INDEX comments_ticket ON comments(ticket_id);
CREATE INDEX events_ticket ON events(ticket_id, at);
`;

export function snapshot(t: Tickets, scope: Scope): Database {
  const db = new Database(":memory:");
  db.exec(SNAPSHOT_DDL);
  const all = t.history(scope);
  const insT = db.prepare(`INSERT INTO tickets VALUES (${Array(25).fill("?").join(",")})`);
  const insC = db.prepare("INSERT INTO comments (ticket_id, author, body, created_at, event) VALUES (?,?,?,?,?)");
  const insE = db.prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const insS = db.prepare("INSERT OR IGNORE INTO statuses VALUES (?,?,?)");
  const insP = db.prepare("INSERT INTO pins VALUES (?,?,?,?,?)");
  const pins = readPins(t).pins;
  db.transaction(() => {
    (t.cfg.statuses ?? []).forEach((s, i) => insS.run(s, i + 1, t.wf.done.includes(s) ? 1 : 0));
    for (const p of pins) insP.run(p.list, p.id, p.note, p.pinned_by, p.pinned_at);
    for (const { ticket: x, log } of all) {
      const f = (k: string) => fieldOf(x, k);
      const branches = new Set<string>();
      for (const c of x.comments) c.branches.forEach((b) => branches.add(b));
      for (const p of Object.values(x.written_by)) p.branches.forEach((b) => branches.add(b));
      const rate = Number(f("repro_rate"));
      insT.run(
        x.id, f("title"), f("type"), f("status"), f("severity"), f("priority"), f("component"),
        f("labels"), f("depends_on"), x.reporter, f("assignee"),
        f("reproducible") === "" ? null : f("reproducible") === "true" ? 1 : 0,
        f("repro_rate") === "" || !Number.isFinite(rate) ? null : rate,
        f("environment"), f("affected_version"), f("date_observed"), f("screenshot"), f("logfile"),
        f("description"), x.created_at, x.updated_at, x.rev,
        Object.keys(x.conflicts).join(","), [...branches].sort().join(","),
        Object.values(x.written_by).some((p) => !p.here) || x.comments.some((c) => !c.here) ? 1 : 0,
      );
      for (const c of x.comments) insC.run(x.id, c.actor, c.body, c.at, c.event);
      for (const e of log) {
        insE.run(e.event, x.id, e.at, e.actor, e.op, JSON.stringify(e.set), JSON.stringify(e.add), JSON.stringify(e.remove),
          e.body, e.body_is ?? null, e.branches.join(","));
      }
    }
  })();
  db.exec("PRAGMA query_only = ON");
  return db;
}
