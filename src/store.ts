import type { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import {
  closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeSync,
} from "fs";
import { basename, dirname, join, relative } from "path";
import { findRoot, loadConfig, type TktConfig } from "./config";
import { addEvent, decodeEvent, getMeta, openDb, removeTicketByPath, setMeta, upsertTicket } from "./db";
import { EXIT, TktError } from "./errors";
import { findAllTickets, findTicketFile, generateId } from "./id";
import { parse, serialize } from "./markdown";
import type { Ticket } from "./schema";

// ── Concurrency model ─────────────────────────────────────────────────────
//
// • Readers never lock. Ticket files are replaced atomically (temp + fsync +
//   rename), so a reader — tkt or an agent's plain `Read` — always sees a
//   complete version.
// • Writers serialize on SQLite's write lock (BEGIN IMMEDIATE on tickets.db).
//   The critical section is: read file → check conditions → write file →
//   update index → append event → COMMIT. The lock is released by the OS if
//   the process dies.
// • The file is the commit point. If a writer dies between rename and COMMIT,
//   the index is stale for that one file; ensureFresh() repairs it on the next
//   tkt command (it compares file mtime/size against the index).
// • Every tkt write bumps `rev`. Writers may pass conditions (--if-rev,
//   --if field=value); a stale write is rejected, never silently applied.

export interface Store {
  root: string;
  ticketsDir: string;
  cfg: TktConfig;
  db: Database;
}

export function openStore(opts: { fresh?: boolean } = {}): Store {
  const root = findRoot();
  const cfg = loadConfig(root);
  const ticketsDir = join(root, ".tickets");
  const store: Store = { root, cfg, ticketsDir, db: openDb(ticketsDir) };
  if (opts.fresh !== false) reportWarnings(ensureFresh(store).warnings);
  return store;
}

/** Who is acting: TKT_ACTOR (set per agent) → $USER → "unknown". */
export function actor(): string {
  return process.env.TKT_ACTOR?.trim() || process.env.USER || "unknown";
}

function locked<T>(db: Database, fn: () => T): T {
  return db.transaction(fn).immediate();
}

// ── Atomic file write ─────────────────────────────────────────────────────

/**
 * Write via temp file + fsync + rename. With `exclusive`, the final step is
 * link() instead of rename(), which fails if the target already exists.
 */
export function atomicWrite(path: string, content: string, exclusive = false): void {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o666);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (exclusive) { linkSync(tmp, path); unlinkSync(tmp); }
    else renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  try { const dfd = openSync(dir, "r"); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch {}
}

// ── Index freshness ───────────────────────────────────────────────────────

/**
 * Bring the index in line with the files on disk: picks up git pull/checkout,
 * hand edits, deletions, and writers that died before COMMIT. Cheap when
 * nothing changed (one readdir per shard + one stat per file, no lock).
 */
export function ensureFresh(store: Store, opts: { full?: boolean } = {}): { indexed: number; removed: number; warnings: string[] } {
  const { db, ticketsDir } = store;

  const diff = () => {
    const rows = new Map<string, { mtime: number; size: number }>();
    for (const r of db.query("SELECT file_path, file_mtime, file_size FROM tickets").all() as any[]) {
      rows.set(r.file_path, { mtime: r.file_mtime, size: r.file_size });
    }
    const files = new Map<string, { mtimeMs: number; size: number }>();
    for (const f of findAllTickets(ticketsDir)) {
      try { const st = statSync(f); files.set(f, { mtimeMs: st.mtimeMs, size: st.size }); } catch {} // vanished mid-scan
    }
    const changed: { path: string; st: { mtimeMs: number; size: number }; dirty: boolean }[] = [];
    for (const [path, st] of files) {
      const r = rows.get(path);
      const dirty = !r || r.mtime !== st.mtimeMs || r.size !== st.size;
      if (dirty || opts.full) changed.push({ path, st, dirty });
    }
    const removed = [...rows.keys()].filter((p) => !files.has(p));
    return { changed, removed };
  };

  const quick = diff();
  if (!quick.changed.length && !quick.removed.length) return { indexed: 0, removed: 0, warnings: [] };

  return locked(db, () => {
    const { changed, removed } = diff(); // recompute under the lock
    const initial = getMeta(db, "indexed") !== "1";
    const warnings: string[] = [];
    const rel = (p: string) => relative(store.root, p);

    // Removals first: a ticket moved between shards appears as remove + add.
    for (const p of removed) {
      const id = removeTicketByPath(db, p);
      if (id && !initial) addEvent(db, { ticket_id: id, rev: null, actor: null, op: "delete", data: { file: rel(p) } });
    }

    let indexed = 0;
    for (const { path: p, st, dirty } of changed) {
      let t: Ticket;
      try {
        t = parse(readFileSync(p, "utf8"));
      } catch (e: any) {
        warnings.push(`${rel(p)}: ${e.message} — skipped`);
        removeTicketByPath(db, p);
        continue;
      }
      for (const w of t.warnings ?? []) warnings.push(`${rel(p)}: ${w}`);
      if (basename(p, ".md") !== t.id) warnings.push(`${rel(p)}: file name does not match id "${t.id}"`);

      const other = db.query("SELECT file_path FROM tickets WHERE id = ? AND file_path != ?").get(t.id, p) as any;
      if (other && existsSync(other.file_path)) {
        warnings.push(`duplicate ticket id ${t.id}: ${rel(other.file_path)} and ${rel(p)} — index uses ${rel(p)}`);
      }

      upsertTicket(db, t, p, st);
      indexed++;
      if (dirty && !initial) {
        addEvent(db, { ticket_id: t.id, rev: t.rev, actor: null, op: "sync", data: { file: rel(p) } });
      }
    }

    if (initial) setMeta(db, "indexed", "1");
    return { indexed, removed: removed.length, warnings };
  });
}

function reportWarnings(warnings: string[]): void {
  for (const w of warnings) console.error(`tkt: warning: ${w}`);
}

// ── Validation ────────────────────────────────────────────────────────────

const ENUMS: Record<string, keyof TktConfig> = {
  status: "statuses", severity: "severities", priority: "priorities",
  component: "components", type: "types", environment: "environments", labels: "labels",
};

/** Map a value to its canonical config spelling (case-insensitive), or throw. */
export function canonical(cfg: TktConfig, field: string, value: string): string {
  const key = ENUMS[field];
  if (!key) return value;
  const allowed = (cfg[key] as string[] | undefined) ?? [];
  const hit = allowed.find((a) => a.toLowerCase() === value.toLowerCase());
  if (hit === undefined) {
    throw new TktError(`Invalid ${field} "${value}". Allowed: ${allowed.join(", ")}`);
  }
  return hit;
}

// ── Writes ────────────────────────────────────────────────────────────────

export function createTicket(store: Store, t: Ticket): { ticket: Ticket; path: string } {
  return locked(store.db, () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const { id, shard } = generateId();
      if (findTicketFile(store.ticketsDir, id)) continue;
      if (store.db.query("SELECT 1 FROM tickets WHERE id = ?").get(id)) continue;

      const ticket: Ticket = { ...t, id, rev: 1 };
      const dir = join(store.ticketsDir, shard);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${id}.md`);
      try {
        atomicWrite(path, serialize(ticket), true);
      } catch (e: any) {
        if (e.code === "EEXIST") continue; // created by a non-tkt writer meanwhile
        throw e;
      }
      upsertTicket(store.db, ticket, path, statSync(path));
      addEvent(store.db, { ticket_id: id, rev: 1, actor: actor(), op: "create", data: { title: ticket.title } });
      return { ticket, path };
    }
    throw new TktError("Could not allocate a unique ticket id");
  });
}

export interface Conditions {
  /** Ticket must be at exactly this rev. */
  ifRev?: number;
  /** Each field must currently have exactly this value ("" = empty). */
  ifFields?: Record<string, string>;
}

export interface Mutation {
  op: string;
  data?: unknown;
}

export class ConflictError extends TktError {
  constructor(message: string, public ticket: Ticket) {
    super(message, EXIT.CONFLICT);
  }
}

/**
 * Read-check-modify-write one ticket under the write lock. `fn` mutates the
 * ticket in place and returns what it did, or null for "nothing to change".
 */
export function mutateTicket(
  store: Store, id: string, fn: (t: Ticket) => Mutation | null, cond: Conditions = {},
): { ticket: Ticket; path: string; changed: boolean } {
  return locked(store.db, () => {
    const path = findTicketFile(store.ticketsDir, id);
    if (!path) throw new TktError(`Ticket ${id} not found.`);
    const t = parse(readFileSync(path, "utf8"));

    checkConditions(store, t, cond);

    const m = fn(t);
    if (!m) return { ticket: t, path, changed: false };

    t.rev += 1;
    t.updated_at = new Date().toISOString();
    atomicWrite(path, serialize(t));
    upsertTicket(store.db, t, path, statSync(path));
    addEvent(store.db, { ticket_id: t.id, rev: t.rev, actor: actor(), op: m.op, data: m.data });
    return { ticket: t, path, changed: true };
  });
}

export function fieldValue(t: Ticket, field: string): string {
  const v = (t as any)[field];
  if (Array.isArray(v)) return v.join(",");
  return v === undefined || v === null ? "" : String(v);
}

function checkConditions(store: Store, t: Ticket, cond: Conditions): void {
  const problems: string[] = [];
  if (cond.ifRev !== undefined && t.rev !== cond.ifRev) {
    problems.push(`${t.id} is at rev ${t.rev}, you expected rev ${cond.ifRev}.`);
  }
  for (const [field, want] of Object.entries(cond.ifFields ?? {})) {
    const have = fieldValue(t, field);
    if (have !== want) problems.push(`${field} is "${have}", you expected "${want}".`);
  }
  if (!problems.length) return;

  const lines = [`Conflict: ${problems.join(" ")}`];
  const since = cond.ifRev ?? -1;
  const events = (store.db
    .query("SELECT * FROM events WHERE ticket_id = ? AND rev > ? ORDER BY seq")
    .all(t.id, since) as any[]).map(decodeEvent);

  if (cond.ifRev !== undefined) {
    if (events.length) {
      lines.push(`Changes since rev ${cond.ifRev}:`);
      for (const e of events) lines.push(`  ${describeEvent(e, t)}`);
    } else {
      lines.push("(change history unavailable — the index was rebuilt since that rev)");
    }
  }
  lines.push(`Re-read with: tkt show ${t.id}   then retry with --if-rev ${t.rev}`);
  throw new ConflictError(lines.join("\n"), t);
}

/** One-line human/agent readable summary of an event. */
export function describeEvent(e: { rev: number | null; actor: string | null; op: string; data: any }, t?: Ticket): string {
  const who = e.actor ?? "external";
  const at = e.rev === null ? "" : `rev ${e.rev} `;
  switch (e.op) {
    case "update": {
      const parts = Object.entries(e.data?.changes ?? {}).map(([f, [a, b]]: [string, any]) =>
        f === "description" ? "description rewritten" : `${f}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
      return `${at}by ${who}: ${parts.join("; ")}`;
    }
    case "comment": {
      const body = t?.comments[e.data?.n]?.body ?? e.data?.excerpt ?? "";
      return `${at}by ${who}: comment ${JSON.stringify(body.length > 300 ? body.slice(0, 300) + "…" : body)}`;
    }
    case "create": return `${at}by ${who}: created ${JSON.stringify(e.data?.title ?? "")}`;
    case "sync":   return `${at}changed outside tkt (git or direct edit): ${e.data?.file ?? ""}`;
    case "delete": return `file removed: ${e.data?.file ?? ""}`;
    default:       return `${at}by ${who}: ${e.op}`;
  }
}
