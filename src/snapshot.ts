import { Database } from "bun:sqlite";
import type { Scope } from "./ledger/ledger";
import { readPins } from "./pins";
import { fieldOf, Tickets } from "./tickets";
import { Workstreams } from "./ws";

// `query` and `report` run against an in-memory SQLite database built from
// the chosen view on every run (docs/tkt-v2-spec.md §7): read-only by
// construction, never stale, no file to keep in sync. Column names follow v1
// so existing templates and queries keep working. `statuses` is the config's
// list in order, with done = 1 for workflow.done: reports use it instead of
// naming statuses. `pins` are the pinned tickets of every list (tkt pins).
// `workstreams`, `workstream_tickets` and `journal` are the workstreams
// (tkt ws, tkt journal); `state` and `entry` are JSON, for json_extract.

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
CREATE TABLE workstreams (
  name TEXT PRIMARY KEY, title TEXT, status TEXT, summary TEXT, shape TEXT, state TEXT, rev INTEGER, conflicts TEXT,
  created_at TEXT, created_by TEXT, updated_at TEXT, updated_by TEXT, tickets_total INTEGER, tickets_done INTEGER, journal_count INTEGER
);
CREATE TABLE workstream_tickets (
  name TEXT, ticket_id TEXT, PRIMARY KEY (name, ticket_id)
);
CREATE TABLE journal (
  name TEXT, n INTEGER, at TEXT, actor TEXT, kind TEXT, title TEXT, entry TEXT, event TEXT PRIMARY KEY
);
CREATE INDEX journal_name ON journal(name, n);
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
  const ws = new Workstreams(t);
  let streams: { summary: ReturnType<Workstreams["list"]>[number]; view: ReturnType<Workstreams["get"]> }[];
  let entries: ReturnType<Workstreams["journal"]>;
  try {
    streams = ws.list(scope, true).map((s) => ({ summary: s, view: ws.get(s.name, scope) }));
    entries = ws.journal(undefined, { last: Infinity }, scope);
  } finally {
    ws.close();
  }
  const insW = db.prepare(`INSERT INTO workstreams VALUES (${Array(15).fill("?").join(",")})`);
  const insWT = db.prepare("INSERT OR IGNORE INTO workstream_tickets VALUES (?,?)");
  const insJ = db.prepare("INSERT OR IGNORE INTO journal VALUES (?,?,?,?,?,?,?,?)");
  db.transaction(() => {
    for (const { summary: s, view: v } of streams) {
      insW.run(s.name, s.title, s.status, s.summary, s.shape, v && v.rev !== null ? JSON.stringify(v.state) : null, s.rev,
        (v?.conflicts ?? []).map((c) => c.path).join(","), v?.created_at || null, v?.created_by || null, s.updated_at, s.updated_by,
        s.progress.total, s.progress.done, s.journal.count);
      for (const x of v?.tickets ?? []) insWT.run(s.name, x.id);
    }
    for (const e of entries) insJ.run(e.name, e.n, e.at, e.actor, e.kind, e.title, JSON.stringify(e.entry), e.event);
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
