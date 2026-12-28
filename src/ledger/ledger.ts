import { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "fs";
import { basename, dirname, join, relative, resolve } from "path";
import {
  EVENT_ID_RE, STREAM_RE, actorSlug, msFromTs, newEventId, normText, parseEvent, serializeEvent, shardOf,
  tsFromMs, validateDraft, type EventDraft, type LedgerEvent,
} from "./event";
import { fold, valueOf, type Folded } from "./fold";
import { atomicWrite, ensureDir, fsyncDir } from "./fsutil";
import {
  OID_RE, addedFiles, catFile, listWorktrees, locateRepo, lsTree, mergeBase, readRefs, refsByReach, remoteDefault, shortRef,
  type GitObject, type Repo, type Worktree,
} from "./git";

// ── Two layers ────────────────────────────────────────────────────────────
//
// Committed record: <worktree>/<root>/<shard>/<stream>/<event>.md — immutable
//   event files, one per action. Git carries them; merges are file unions.
//
// Live store: <git-common-dir>/tkt/<root>.db — SQLite, shared by every
//   worktree of the repository on this machine, never committed. It holds:
//     • the write lock (BEGIN IMMEDIATE) — one per repository, not per checkout
//     • an index of which event files exist in which worktree, and in which
//       branches that no worktree has checked out (see scanRefs)
//     • the live view: the fold of the union of all of those events
//     • rev per stream and the change feed (signalling)
//   It is a cache: deleting it loses nothing but feed history.
//
// Readers take no lock: a lock-free scan detects changes made outside the
// ledger (git checkout/merge/pull, deleted worktrees) and only then applies
// them under the lock. Writers hold the lock across scan → check conditions →
// write files → index → commit.

export type Scope = "live" | "branch";

export interface Conditions {
  /** Stream must not exist yet (in the live view or this branch). */
  create?: boolean;
  /** Live rev must still be exactly this. */
  ifRev?: number;
  /** Fields must currently have exactly this value, or one of these values ("" = empty). A conflicted field never matches. */
  ifFields?: Record<string, string | string[]>;
}

export interface BatchItem {
  stream: string;
  draft: EventDraft;
  cond?: Conditions;
}

export interface Appended {
  stream: string;
  id: string;
  path: string;
  rev: number;
  state: Folded;
}

export interface StreamView extends Folded {
  scope: Scope;
  /** Live rev: the change-feed position of this stream's last change. CAS token. */
  rev: number;
  events: LedgerEvent[];
  /** Event id → where the file is: worktrees (with branch), and branches not checked out (top ""). */
  where: Record<string, Worktree[]>;
}

export interface FeedRow {
  seq: number;
  at: string;
  stream: string;
  event: string;
  kind: "add" | "remove";
  actor: string | null;
  op: string | null;
  worktree: string | null;
}

export interface Changes {
  cursor: string;
  reset: boolean;
  rows: FeedRow[];
}

export class LedgerError extends Error {
  constructor(message: string, public code = 1) { super(message); }
}

export interface ChangeSince { rev: number; actor: string | null; op: string | null; summary: string }

export class LedgerConflict extends LedgerError {
  constructor(message: string, public changes: ChangeSince[] = []) { super(message, 3); }
}

/** The write lock was not acquired within the busy timeout. Nothing was written. */
export class LedgerBusy extends LedgerError {
  constructor(message: string) { super(message, 5); }
}

export interface LedgerOptions {
  /** Ledger root inside this checkout, e.g. <repo>/.tickets */
  dir: string;
  actor?: string;
  /** Clock (ms). Tests inject skewed clocks. */
  now?: () => number;
  /** How long a writer waits for the write lock before giving up with LedgerBusy (default 15 s). */
  busyTimeoutMs?: number;
  /** Called after a committed change with the streams whose live state changed (or that left the live view). */
  onChange?: (streams: string[]) => void;
  /** Called with problems a scan found (unparsable files, unreadable branches). Reads never fail on them. */
  onWarning?: (message: string) => void;
}

/** Test-only fault injection. */
export interface Hooks {
  afterWrite?: (index: number) => void;
}

export const LIVE_SCHEMA = 2;
const RACY_NS = 2_000_000_000n;

const DDL = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE worktrees (top TEXT PRIMARY KEY, branch TEXT NOT NULL);
  CREATE TABLE dirs (path TEXT PRIMARY KEY, worktree TEXT NOT NULL, fp TEXT);
  CREATE TABLE events (id TEXT PRIMARY KEY, stream TEXT NOT NULL, json TEXT NOT NULL);
  CREATE INDEX events_stream ON events(stream);
  CREATE TABLE present (worktree TEXT NOT NULL, stream TEXT NOT NULL, id TEXT NOT NULL,
                        PRIMARY KEY (worktree, stream, id));
  CREATE INDEX present_id ON present(id);
  CREATE INDEX present_stream ON present(stream);
  CREATE TABLE refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL, base TEXT NOT NULL);
  CREATE TABLE streams (stream TEXT PRIMARY KEY, rev INTEGER NOT NULL, state TEXT NOT NULL);
  CREATE TABLE feed (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, stream TEXT NOT NULL,
                     event TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT, op TEXT, worktree TEXT);
  CREATE INDEX feed_stream ON feed(stream, seq);
  CREATE INDEX feed_event ON feed(event);
`;

// A "source" is where event files are found: a worktree (key = its directory)
// or a branch no worktree has checked out (key = its full ref name).
interface Add {
  worktree: string; stream: string; id: string;
  /** File path; for a branch, a display path "<branch>:<root>/<file>". */
  path: string;
  /** Branch sources: blob id, and its contents when the event is not indexed yet. */
  blob?: string; text?: string;
}
interface Rem { worktree: string; stream: string; id: string }
interface Fp { path: string; worktree: string; fp: string | null }
interface RefRow { name: string; oid: string; base: string }
interface Diff {
  adds: Add[];
  removes: Rem[];
  fps: Fp[];
  worktrees: Worktree[];
  dropWorktrees: string[];
  refs: RefRow[];
  dropRefs: string[];
  /** New signature of the refs and checked-out heads, when it changed. */
  refsig?: string;
  warnings: string[];
  dirty: boolean;
}
interface Plan { ev: LedgerEvent; path: string }

export class Ledger {
  readonly dir: string;
  /** Top of the worktree this ledger was opened from. */
  readonly top: string;
  /** Ledger root relative to the worktree top (same in every worktree). */
  readonly rel: string;
  readonly repo: Repo | null;
  readonly livePath: string;
  readonly db: Database;
  actor: string;
  private now: () => number;
  /** Git lookups (immutable objects) shared by the scans of one operation. */
  private memo = new Map<string, any>();
  private busyMs: number;
  private onChange?: (streams: string[]) => void;
  private onWarning?: (message: string) => void;
  /** Set only inside appendAs. */
  private recordAs: { actor: string; at: number } | null = null;
  /** Streams restated inside the current write transaction. */
  private changed = new Set<string>();

  static open(opts: LedgerOptions): Ledger {
    return new Ledger(opts);
  }

  private constructor(opts: LedgerOptions) {
    const dir = realish(resolve(opts.dir));
    this.repo = locateRepo(dir);
    if (this.repo) {
      this.top = this.repo.top;
      this.rel = relative(this.top, dir);
      if (!this.rel || this.rel.startsWith("..")) throw new LedgerError(`${dir} is not inside the worktree ${this.top}`);
      this.livePath = join(this.repo.commonDir, "tkt", `${this.rel.replace(/[^A-Za-z0-9_-]+/g, "_")}.db`);
    } else {
      this.top = dirname(dir);
      this.rel = basename(dir);
      this.livePath = join(dir, ".live", "live.db");
    }
    this.dir = dir;
    this.actor = opts.actor ?? (process.env.TKT_ACTOR?.trim() || process.env.USER || "unknown");
    this.now = opts.now ?? Date.now;
    this.busyMs = opts.busyTimeoutMs ?? 15_000;
    this.onChange = opts.onChange;
    this.onWarning = opts.onWarning;
    this.db = openLive(this.livePath, this.busyMs);
  }

  close(): void {
    this.db.close();
  }

  worktrees(): Worktree[] {
    return this.repo ? listWorktrees(this.repo) : [{ top: this.top, branch: "" }];
  }

  pathOf(stream: string, id: string): string {
    return join(this.dir, shardOf(stream), stream, `${id}.md`);
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  /** Current state of one stream: the live view (default) or this checkout's branch. */
  read(stream: string, opts: { scope?: Scope } = {}): StreamView | null {
    const scope = opts.scope ?? "live";
    this.refresh();
    return this.snapshot(() => {
      const evs = scope === "branch" ? this.branchEvents(stream, this.top) : this.liveEvents(stream);
      if (!evs.length) return null;
      const { state, events } = fold(stream, evs);
      return { ...state, scope, rev: this.revOf(stream), events, where: this.whereOf(stream) };
    });
  }

  /** States of all streams in the chosen view. */
  list(opts: { scope?: Scope } = {}): (Folded & { rev: number })[] {
    const scope = opts.scope ?? "live";
    this.refresh();
    return this.snapshot(() => {
      if (scope === "live") {
        return (this.db.query("SELECT rev, state FROM streams ORDER BY stream").all() as any[])
          .map((r) => ({ ...JSON.parse(r.state), rev: r.rev }));
      }
      const streams = (this.db.query("SELECT DISTINCT stream FROM present WHERE worktree = ? ORDER BY stream")
        .all(this.top) as any[]).map((r) => r.stream as string);
      return streams.map((s) => ({ ...fold(s, this.branchEvents(s, this.top)).state, rev: this.revOf(s) }));
    });
  }

  /** Every stream in the chosen view, with events and locations: one scan, one snapshot. */
  readAll(opts: { scope?: Scope } = {}): StreamView[] {
    const scope = opts.scope ?? "live";
    this.refresh();
    return this.snapshot(() => {
      const rows = (scope === "branch"
        ? this.db.query("SELECT e.stream, e.json FROM present p JOIN events e ON e.id = p.id WHERE p.worktree = ?").all(this.top)
        : this.db.query("SELECT stream, json FROM events").all()) as any[];
      const by = new Map<string, LedgerEvent[]>();
      for (const r of rows) (by.get(r.stream) ?? by.set(r.stream, []).get(r.stream)!).push(JSON.parse(r.json));
      const where = this.whereOf(null);
      const revs = new Map((this.db.query("SELECT stream, rev FROM streams").all() as any[]).map((r) => [r.stream as string, r.rev as number]));
      return [...by.keys()].sort().map((stream) => {
        const { state, events } = fold(stream, by.get(stream)!);
        const w: Record<string, Worktree[]> = {};
        for (const e of events) if (where[e.id]) w[e.id] = where[e.id]!;
        return { ...state, scope, rev: revs.get(stream) ?? 0, events, where: w };
      });
    });
  }

  /**
   * The live view of some streams as the index has it now, without scanning,
   * for work done in onChange (a scan has just run). null: the stream left
   * the live view. `worktrees`: the checked-out worktrees the index knows.
   */
  peek(streams: string[]): { views: Map<string, StreamView | null>; worktrees: string[] } {
    return this.snapshot(() => {
      const views = new Map<string, StreamView | null>();
      for (const s of streams) {
        const evs = this.liveEvents(s);
        if (!evs.length) { views.set(s, null); continue; }
        const { state, events } = fold(s, evs);
        views.set(s, { ...state, scope: "live", rev: this.revOf(s), events, where: this.whereOf(s) });
      }
      const worktrees = (this.db.query("SELECT top FROM worktrees WHERE top != '' ORDER BY top").all() as any[]).map((r) => r.top as string);
      return { views, worktrees };
    });
  }

  /** Current revs, without scanning (0: not in the live view). */
  revs(streams: string[]): Map<string, number> {
    return this.snapshot(() => new Map(streams.map((s) => [s, this.revOf(s)])));
  }

  /**
   * Change feed after `since` (cursor "epoch:seq"), optionally for one stream.
   * Without `since`, from the start; or with `tail`, the last `limit` rows and the current cursor.
   * `scan: false` reads the feed as it is, for pollers that scan on their own schedule.
   */
  changes(since?: string, limit = 100, stream?: string, tail = false, scan = true): Changes {
    if (scan) this.refresh();
    return this.snapshot(() => {
      const epoch = this.meta("epoch")!;
      const head = this.maxSeq();
      let after = 0;
      if (since) {
        const m = /^([0-9a-f]+):(\d+)$/.exec(since);
        if (!m) throw new LedgerError(`invalid cursor "${since}" (expected epoch:seq)`);
        if (m[1] !== epoch) return { cursor: `${epoch}:${head}`, reset: true, rows: [] };
        after = Number(m[2]);
      }
      const order = !since && tail ? "DESC" : "";
      const rows = (stream
        ? this.db.query(`SELECT * FROM feed WHERE seq > ? AND stream = ? ORDER BY seq ${order} LIMIT ?`).all(after, stream, limit)
        : this.db.query(`SELECT * FROM feed WHERE seq > ? ORDER BY seq ${order} LIMIT ?`).all(after, limit)) as FeedRow[];
      if (order) return { cursor: `${epoch}:${head}`, reset: false, rows: rows.reverse() };
      const last = rows.length === limit ? rows[rows.length - 1]!.seq : head;
      return { cursor: `${epoch}:${last}`, reset: false, rows };
    });
  }

  /** Resolve when the feed moves past `since` (true) or the timeout passes (false). */
  async wait(since: string, timeoutMs: number): Promise<boolean> {
    const m = /^([0-9a-f]+):(\d+)$/.exec(since);
    if (!m) throw new LedgerError(`invalid cursor "${since}"`);
    const deadline = Date.now() + timeoutMs;
    let lastScan = 0;
    for (;;) {
      if (Date.now() - lastScan >= 1000) { this.refresh(); lastScan = Date.now(); }
      if (this.meta("epoch") !== m[1] || this.maxSeq() > Number(m[2])) return true;
      if (Date.now() >= deadline) return false;
      await Bun.sleep(50);
    }
  }

  /** Streams with at least one live event that is not in this checkout (changes not merged here yet). */
  unmergedStreams(): Set<string> {
    this.refresh();
    return this.snapshot(() => new Set((this.db.query(
      "SELECT DISTINCT e.stream FROM events e WHERE NOT EXISTS (SELECT 1 FROM present p WHERE p.id = e.id AND p.worktree = ?)",
    ).all(this.top) as any[]).map((r) => r.stream as string)));
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  append(stream: string, draft: EventDraft, cond: Conditions = {}, hooks: Hooks = {}): Appended {
    return this.batch([{ stream, draft, cond }], hooks)[0]!;
  }

  /**
   * Append recorded as another actor at another time, for imports (tkt
   * migrate). The time still moves past the parents, so the order holds.
   */
  appendAs(stream: string, draft: EventDraft, as: { actor: string; at: number }, cond: Conditions = {}): Appended {
    this.recordAs = { actor: actorSlug(as.actor), at: as.at };
    try {
      return this.append(stream, draft, cond);
    } finally {
      this.recordAs = null;
    }
  }

  /** A batch recorded as another actor at another time (a server's per-request actor). */
  batchAs(items: BatchItem[], as: { actor: string; at: number }): Appended[] {
    this.recordAs = { actor: actorSlug(as.actor), at: as.at };
    try {
      return this.batch(items);
    } finally {
      this.recordAs = null;
    }
  }

  /**
   * Append one event to each of several streams, all-or-nothing: every
   * condition is checked before anything is written, and a crash part-way is
   * rolled back on the next open (a journal lists the files being written).
   */
  batch(items: BatchItem[], hooks: Hooks = {}): Appended[] {
    if (!items.length) return [];
    const streams = new Set<string>();
    for (const it of items) {
      if (!STREAM_RE.test(it.stream)) throw new LedgerError(`invalid stream id "${it.stream}"`);
      if (streams.has(it.stream)) throw new LedgerError(`stream ${it.stream} appears twice in one batch`);
      streams.add(it.stream);
      try { validateDraft(it.draft); } catch (e: any) { throw new LedgerError(e.message); }
    }

    const journal = { path: null as string | null };
    this.memo.clear();
    const out = this.locked(() => {
      this.recover();
      this.apply(this.scan());

      const problems: string[] = [];
      const changes: ChangeSince[] = [];
      const plans = items.map((it) => this.plan(it, problems, changes));
      if (problems.length) throw new LedgerConflict(`Conflict: ${problems.join("\n")}`, changes);

      const written: string[] = [];
      try {
        if (plans.length > 1) {
          journal.path = join(dirname(this.livePath), `pending-${process.pid}-${randomBytes(4).toString("hex")}.json`);
          atomicWrite(journal.path, JSON.stringify(plans.map((p) => p.path)));
        }
        plans.forEach((p, i) => {
          this.writeEvent(p);
          written.push(p.path);
          hooks.afterWrite?.(i);
        });
        return plans.map((p) => this.recordLocal(p));
      } catch (e) {
        for (const f of written) try { unlinkSync(f); } catch {}
        if (journal.path) { try { unlinkSync(journal.path); } catch {} journal.path = null; }
        throw e;
      }
    });
    if (journal.path) try { unlinkSync(journal.path); } catch {}
    return out;
  }

  /** Drop the live index and rebuild it from the files. Starts a new feed epoch. */
  rebuild(): string[] {
    this.memo.clear();
    return this.warned(this.locked(() => {
      this.recover();
      this.db.exec("DELETE FROM present; DELETE FROM events; DELETE FROM dirs; DELETE FROM streams; DELETE FROM worktrees; DELETE FROM refs; DELETE FROM feed;");
      this.db.run("DELETE FROM meta WHERE key = 'refsig'");
      this.setMeta("epoch", randomBytes(4).toString("hex"));
      const d = this.scan();
      return [...d.warnings, ...this.apply(d)];
    }));
  }

  /** Bring the live index in line with all worktrees. Lock-free unless something changed. */
  refresh(): string[] {
    this.memo.clear();
    const d = this.scan();
    if (!d.dirty) {
      // Remembering directory fingerprints is an optimisation: never wait for the lock for it.
      const stale = d.fps.filter((f) => f.fp !== null);
      if (stale.length) this.tryLocked(() => this.storeFps(stale));
      return this.warned(d.warnings);
    }
    return this.warned(this.locked(() => {
      this.recover();
      const d2 = this.scan();
      return [...d2.warnings, ...this.apply(d2)];
    }));
  }

  private warned(ws: string[]): string[] {
    if (this.onWarning) for (const w of ws) this.onWarning(w);
    return ws;
  }

  // ── Internals: planning and writing ─────────────────────────────────────

  private plan(it: BatchItem, problems: string[], changes: ChangeSince[]): Plan {
    const { stream, draft } = it;
    const c = it.cond ?? {};
    const live = this.liveEvents(stream);
    const branch = this.branchEvents(stream, this.top);
    const lf = live.length ? fold(stream, live).state : null;
    const rev = lf ? this.revOf(stream) : 0;

    if (c.create) {
      if (lf || branch.length) problems.push(`${stream} already exists.`);
    } else if (!lf) {
      throw new LedgerError(`${stream} not found`);
    }
    if (c.ifRev !== undefined && rev !== c.ifRev) {
      const since = this.changesSince(stream, c.ifRev);
      changes.push(...since);
      problems.push(`${stream} is at rev ${rev}, you expected rev ${c.ifRev}.` +
        (since.length ? "\nChanges since then:\n" + since.map((x) => `  rev ${x.rev}: ${x.actor ?? "?"} ${x.op ?? "?"} ${x.summary}`.trimEnd()).join("\n") : ""));
    }
    for (const [f, want] of Object.entries(c.ifFields ?? {})) {
      const reg = lf?.fields[f];
      if (reg?.alternatives) {
        const vals = [reg.value, ...reg.alternatives.map((a) => a.value)].map((v) => JSON.stringify(v)).join(" vs ");
        problems.push(`${stream}: ${f} is conflicted (${vals}); resolve it before a conditional write.`);
        continue;
      }
      const have = lf ? valueOf(lf, f) : "";
      const wants = Array.isArray(want) ? want : [want];
      if (!wants.includes(have)) {
        problems.push(`${stream}: ${f} is "${have}", you expected ${wants.length === 1 ? `"${wants[0]}"` : `one of ${wants.map((w) => `"${w}"`).join(", ")}`}.`);
      }
    }

    // Parents = heads of the live view ∪ heads of this branch. The live heads
    // record what the writer saw; the branch heads keep this branch's own
    // history connected when the other branches are not merged into it.
    const bf = branch.length ? fold(stream, branch).state : null;
    const parents = [...new Set([...(lf?.heads ?? []), ...(bf?.heads ?? [])])].sort();
    const actor = this.recordAs?.actor ?? this.actor;
    let ms = this.recordAs?.at ?? this.now();
    for (const p of parents) ms = Math.max(ms, msFromTs(EVENT_ID_RE.exec(p)![1]!) + 1);
    const ts = tsFromMs(ms);
    const ev: LedgerEvent = {
      id: newEventId(ts, actor), stream, ts, actor, op: draft.op.trim(), parents,
      set: { ...(draft.set ?? {}) }, add: { ...(draft.add ?? {}) }, remove: { ...(draft.remove ?? {}) },
      body: normText(draft.body),
    };
    if (draft.bodyIs) ev.bodyIs = draft.bodyIs;
    if (draft.extra && Object.keys(draft.extra).length) ev.extra = { ...draft.extra };
    return { ev, path: this.pathOf(stream, ev.id) };
  }

  private writeEvent(p: Plan): void {
    ensureDir(dirname(p.path));
    for (let attempt = 0; ; attempt++) {
      try {
        atomicWrite(p.path, serializeEvent(p.ev), true);
        return;
      } catch (e: any) {
        if (e.code !== "EEXIST" || attempt >= 5) throw e;
        p.ev.id = newEventId(p.ev.ts, p.ev.actor);
        p.path = this.pathOf(p.ev.stream, p.ev.id);
      }
    }
  }

  private recordLocal(p: Plan): Appended {
    const { ev } = p;
    this.db.run("INSERT OR REPLACE INTO events (id, stream, json) VALUES (?,?,?)", [ev.id, ev.stream, JSON.stringify(ev)]);
    this.db.run("INSERT OR IGNORE INTO present (worktree, stream, id) VALUES (?,?,?)", [this.top, ev.stream, ev.id]);
    this.feed(ev.stream, ev.id, "add", ev.actor, ev.op, this.top);
    // The directory changed; make the next scan re-read it rather than trust a racy mtime.
    this.db.run("INSERT OR REPLACE INTO dirs (path, worktree, fp) VALUES (?,?,NULL)", [dirname(p.path), this.top]);
    const { rev, state } = this.restate(ev.stream)!;
    return { stream: ev.stream, id: ev.id, path: p.path, rev, state };
  }

  // ── Internals: scanning worktrees ───────────────────────────────────────

  /** Compare every worktree's files with the index. No lock, no writes. */
  private scan(): Diff {
    const d: Diff = { adds: [], removes: [], fps: [], worktrees: [], dropWorktrees: [], refs: [], dropRefs: [], warnings: [], dirty: false };
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const wts = this.worktrees();

    const known = new Map((this.db.query("SELECT top, branch FROM worktrees").all() as any[]).map((r) => [r.top, r.branch]));
    for (const w of wts) if (known.get(w.top) !== w.branch) d.worktrees.push(w);
    const tops = new Set(wts.map((w) => w.top));
    for (const t of known.keys()) if (!tops.has(t)) d.dropWorktrees.push(t);

    const fpRows = new Map((this.db.query("SELECT path, fp FROM dirs").all() as any[]).map((r) => [r.path, r.fp]));
    const qStreams = this.db.query("SELECT DISTINCT stream FROM present WHERE worktree = ?");
    const qIds = this.db.query("SELECT id FROM present WHERE worktree = ? AND stream = ?");

    for (const w of wts) {
      const root = join(w.top, this.rel);
      const indexed = new Set((qStreams.all(w.top) as any[]).map((r) => r.stream as string));
      const onDisk = new Map<string, string[]>();
      for (const shard of subdirs(root)) {
        if (!/^[0-9a-f]$/.test(shard)) continue;
        for (const s of subdirs(join(root, shard))) {
          if (!STREAM_RE.test(s)) continue;
          (onDisk.get(s) ?? onDisk.set(s, []).get(s)!).push(join(root, shard, s));
        }
      }
      for (const [s, dirs] of onDisk) {
        const fps = dirs.map(fingerprint);
        if (indexed.has(s) && dirs.every((p, k) => fps[k] && fpRows.get(p) === fps[k]!.fp)) continue;

        const files = new Map<string, string>();
        for (const dir of dirs) {
          for (const f of entries(dir)) {
            if (f.startsWith(".") || !f.endsWith(".md")) continue;
            const id = f.slice(0, -3);
            if (!EVENT_ID_RE.test(id)) { d.warnings.push(`${relative(w.top, join(dir, f))}: not an event file name — ignored`); continue; }
            files.set(id, join(dir, f));
          }
        }
        const have = new Set((qIds.all(w.top, s) as any[]).map((r) => r.id as string));
        for (const [id, path] of files) if (!have.has(id)) d.adds.push({ worktree: w.top, stream: s, id, path });
        for (const id of have) if (!files.has(id)) d.removes.push({ worktree: w.top, stream: s, id });
        dirs.forEach((p, k) => {
          const f = fps[k];
          const fp = f && nowNs - f.mtimeNs > RACY_NS ? f.fp : null;
          if (fpRows.get(p) !== fp) d.fps.push({ path: p, worktree: w.top, fp });
        });
      }
      for (const s of indexed) {
        if (onDisk.has(s)) continue;
        for (const r of qIds.all(w.top, s) as any[]) d.removes.push({ worktree: w.top, stream: s, id: r.id });
      }
    }
    if (this.repo) this.scanRefs(d, wts);
    d.dirty = d.adds.length > 0 || d.removes.length > 0 || d.worktrees.length > 0 || d.dropWorktrees.length > 0
      || d.refs.length > 0 || d.dropRefs.length > 0 || d.refsig !== undefined;
    return d;
  }

  /**
   * Committed events on branches that no worktree has checked out also count:
   * every local branch, and the remote's default branch (where merged pull
   * requests land, visible after `git fetch`).
   *
   * - A branch whose tip is reachable from a checked-out HEAD, or (a local
   *   branch) from the remote's default branch, is skipped: its events are in
   *   that history already.
   * - Any other branch contributes the event files it *added* since its merge
   *   base with the checked-out HEADs (and the remote's default branch): what
   *   merging it would bring in. Events it only inherited are not its own; if
   *   main later removed one (a revert), it stays removed.
   *
   * Refs are read from files on every scan. Git runs only when a ref or a
   * checked-out HEAD moved, and the cost is proportional to each branch's own
   * changes, not to the size of the ledger.
   */
  private scanRefs(d: Diff, wts: Worktree[]): void {
    const cd = this.repo!.commonDir;
    let all: Map<string, string>;
    try { all = readRefs(cd); } catch (e: any) { d.warnings.push(`cannot read branches: ${e.message}`); return; }
    const oidOf = (n: string) => { const v = all.get(n); return v && OID_RE.test(v) ? v : null; };
    const checkedOut = new Set(wts.map((w) => w.branch));
    const heads = [...new Set(wts.map((w) => w.detached ?? oidOf(`refs/heads/${w.branch}`)).filter((h): h is string => !!h))].sort();
    const locals = [...all.keys()].filter((n) => n.startsWith("refs/heads/") && oidOf(n) && !checkedOut.has(n.slice(11))).sort();
    const remote = remoteDefault(all);

    const sig = locals.length || remote
      ? Bun.hash(JSON.stringify([heads, [...locals, remote ?? ""].map((n) => `${n}=${all.get(n)}`)])).toString(36)
      : "";
    if (sig === this.meta("refsig")) return;

    try {
      let wanted: string[] = [];
      let remoteOid: string | null = null;
      if (sig) {
        const unmerged = this.cached(`reach:${heads}`, () => refsByReach(cd, "--no-merged", heads));
        const r = remote && unmerged.has(remote) ? remote : null;
        const ls = locals.filter((n) => unmerged.has(n));
        remoteOid = r && oidOf(r);
        const covered: Set<string> = remoteOid && ls.length ? this.cached(`merged:${remoteOid}`, () => refsByReach(cd, "--merged", [remoteOid!])) : new Set();
        wanted = [...ls.filter((n) => !covered.has(n)), ...(r ? [r] : [])];
      }

      const known = new Map((this.db.query("SELECT name, oid, base FROM refs").all() as RefRow[]).map((r) => [r.name, r]));
      const qHave = this.db.query("SELECT stream, id FROM present WHERE worktree = ?");
      const refs: RefRow[] = [], adds: Add[] = [], removes: Rem[] = [];
      for (const n of wanted) {
        const oid = oidOf(n)!;
        const others = remoteOid && oid !== remoteOid ? [...heads, remoteOid] : heads;
        const base = this.cached(`base:${oid}:${others}`, () => mergeBase(cd, oid, others)) ?? "";
        const k = known.get(n);
        if (k && k.oid === oid && k.base === base) continue;
        refs.push({ name: n, oid, base });
        const files = this.cached(`added:${base}:${oid}`, () => this.addedEvents(base, oid));
        const have = qHave.all(n) as { stream: string; id: string }[];
        const haveIds = new Set(have.map((h) => h.id));
        for (const [id, f] of files) {
          if (!haveIds.has(id)) adds.push({ worktree: n, stream: f.stream, id, path: `${shortRef(n)}:${this.rel}/${f.path}`, blob: f.blob });
        }
        for (const h of have) if (!files.has(h.id)) removes.push({ worktree: n, stream: h.stream, id: h.id });
      }
      const indexed = this.db.query("SELECT 1 FROM events WHERE id = ?");
      const need = adds.filter((a) => !indexed.get(a.id));
      this.objects(need.map((a) => a.blob!), true).forEach((o, k) => { if (o?.data) need[k]!.text = o.data.toString("utf8"); });

      d.refs.push(...refs);
      d.dropRefs.push(...[...known.keys()].filter((n) => !wanted.includes(n)));
      d.adds.push(...adds);
      d.removes.push(...removes);
      d.refsig = sig;
    } catch (e: any) {
      // Leave the index as it is and try again next time.
      d.warnings.push(`branches not checked out are not indexed: ${e.message}`);
    }
  }

  /** Event files a commit added since `base` (all of them if there is no base): id → stream, path, blob. */
  private addedEvents(base: string, oid: string): Map<string, { stream: string; path: string; blob: string }> {
    const cd = this.repo!.commonDir;
    const files = base ? addedFiles(cd, base, oid, this.rel) : lsTree(cd, oid, this.rel);
    const out = new Map<string, { stream: string; path: string; blob: string }>();
    for (const [path, blob] of files) {
      const m = /^[0-9a-f]\/([^/]+)\/([^/]+)\.md$/.exec(path);
      if (m && STREAM_RE.test(m[1]!) && EVENT_ID_RE.test(m[2]!)) out.set(m[2]!, { stream: m[1]!, path, blob });
    }
    return out;
  }

  /** catFile, remembering each answer for the rest of the operation. */
  private objects(specs: string[], data: boolean): (GitObject | null)[] {
    const key = (s: string) => `${data ? "blob" : "check"}:${s}`;
    const miss = [...new Set(specs.filter((s) => !this.memo.has(key(s))))];
    catFile(this.repo!.commonDir, miss, data).forEach((o, k) => this.memo.set(key(miss[k]!), o));
    return specs.map((s) => this.memo.get(key(s)) ?? null);
  }

  private cached<T>(key: string, fn: () => T): T {
    if (!this.memo.has(key)) this.memo.set(key, fn());
    return this.memo.get(key);
  }

  /** Apply a scan diff. Must run under the lock. */
  private apply(d: Diff): string[] {
    const warnings: string[] = [];
    const touched = new Set<string>();
    const removes = [...d.removes];
    const bad = new Set<string>();

    for (const w of d.worktrees) this.db.run("INSERT OR REPLACE INTO worktrees (top, branch) VALUES (?,?)", [w.top, w.branch]);
    for (const r of d.refs) this.db.run("INSERT OR REPLACE INTO refs (name, oid, base) VALUES (?,?,?)", [r.name, r.oid, r.base]);
    if (d.refsig !== undefined) this.setMeta("refsig", d.refsig);
    for (const t of [...d.dropWorktrees, ...d.dropRefs]) {
      for (const r of this.db.query("SELECT stream, id FROM present WHERE worktree = ?").all(t) as any[]) {
        removes.push({ worktree: t, stream: r.stream, id: r.id });
      }
      this.db.run("DELETE FROM worktrees WHERE top = ?", [t]);
      this.db.run("DELETE FROM dirs WHERE worktree = ?", [t]);
      this.db.run("DELETE FROM refs WHERE name = ?", [t]);
    }

    const cached = this.db.query("SELECT json FROM events WHERE id = ?");
    const anywhere = this.db.query("SELECT 1 FROM present WHERE id = ? LIMIT 1");

    // Adds before removes: an event that moved between worktrees never leaves the live view.
    for (const a of [...d.adds].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
      let ev: LedgerEvent;
      const c = cached.get(a.id) as any;
      if (c) {
        ev = JSON.parse(c.json);
      } else {
        try {
          const text = a.blob ? a.text : readFileSync(a.path, "utf8");
          if (text === undefined) throw new Error("object missing from the repository (partial clone?)");
          ev = parseEvent(text, a.stream, a.id);
        } catch (e: any) {
          warnings.push(`${a.blob ? a.path : relative(a.worktree, a.path)}: ${e.code === "ENOENT" ? "vanished during scan" : e.message} — ignored`);
          if (!a.blob) bad.add(dirname(a.path));
          continue;
        }
        this.db.run("INSERT INTO events (id, stream, json) VALUES (?,?,?)", [ev.id, ev.stream, JSON.stringify(ev)]);
      }
      const wasLive = !!anywhere.get(a.id);
      this.db.run("INSERT OR IGNORE INTO present (worktree, stream, id) VALUES (?,?,?)", [a.worktree, a.stream, a.id]);
      if (!wasLive) { this.feed(a.stream, a.id, "add", ev.actor, ev.op, a.worktree); touched.add(a.stream); }
    }
    for (const r of removes) {
      this.db.run("DELETE FROM present WHERE worktree = ? AND stream = ? AND id = ?", [r.worktree, r.stream, r.id]);
      if (anywhere.get(r.id)) continue;
      const c = cached.get(r.id) as any;
      const ev = c ? (JSON.parse(c.json) as LedgerEvent) : null;
      this.feed(r.stream, r.id, "remove", ev?.actor ?? null, ev?.op ?? null, r.worktree);
      this.db.run("DELETE FROM events WHERE id = ?", [r.id]);
      touched.add(r.stream);
    }
    this.storeFps(d.fps.map((f) => (bad.has(f.path) ? { ...f, fp: null } : f)));
    for (const s of touched) this.restate(s);
    return warnings;
  }

  private storeFps(fps: Fp[]): void {
    const q = this.db.prepare("INSERT OR REPLACE INTO dirs (path, worktree, fp) VALUES (?,?,?)");
    for (const f of fps) q.run(f.path, f.worktree, f.fp);
  }

  /** Roll back batches whose writer died before committing. Must run under the lock. */
  private recover(): void {
    const dir = dirname(this.livePath);
    for (const f of entries(dir)) {
      if (!/^pending-.*\.json$/.test(f)) continue;
      const jp = join(dir, f);
      let paths: string[] = [];
      try { paths = JSON.parse(readFileSync(jp, "utf8")); } catch {}
      const committed = paths.some((p) =>
        this.db.query("SELECT 1 FROM feed WHERE event = ? AND kind = 'add' LIMIT 1").get(basename(p, ".md")));
      if (!committed) {
        for (const p of paths) { try { unlinkSync(p); fsyncDir(dirname(p)); } catch {} }
      }
      try { unlinkSync(jp); } catch {}
    }
  }

  // ── Internals: index helpers ────────────────────────────────────────────

  private restate(stream: string): { rev: number; state: Folded } | null {
    this.changed.add(stream);
    const evs = this.liveEvents(stream);
    if (!evs.length) { this.db.run("DELETE FROM streams WHERE stream = ?", [stream]); return null; }
    const { state } = fold(stream, evs);
    const rev = (this.db.query("SELECT MAX(seq) AS m FROM feed WHERE stream = ?").get(stream) as any).m as number;
    this.db.run("INSERT OR REPLACE INTO streams (stream, rev, state) VALUES (?,?,?)", [stream, rev, JSON.stringify(state)]);
    return { rev, state };
  }

  private feed(stream: string, event: string, kind: "add" | "remove", actor: string | null, op: string | null, wt: string): void {
    this.db.run("INSERT INTO feed (at, stream, event, kind, actor, op, worktree) VALUES (?,?,?,?,?,?,?)",
      [new Date().toISOString(), stream, event, kind, actor, op, wt]);
  }

  private liveEvents(stream: string): LedgerEvent[] {
    return (this.db.query("SELECT json FROM events WHERE stream = ?").all(stream) as any[]).map((r) => JSON.parse(r.json));
  }

  private branchEvents(stream: string, top: string): LedgerEvent[] {
    return (this.db.query(
      "SELECT e.json FROM present p JOIN events e ON e.id = p.id WHERE p.worktree = ? AND p.stream = ?",
    ).all(top, stream) as any[]).map((r) => JSON.parse(r.json));
  }

  /** Event id → locations, for one stream (or all with null). */
  private whereOf(stream: string | null): Record<string, Worktree[]> {
    const out: Record<string, Worktree[]> = {};
    const sql = "SELECT p.id, p.worktree, w.branch FROM present p LEFT JOIN worktrees w ON w.top = p.worktree";
    for (const r of (stream === null
      ? this.db.query(`${sql} ORDER BY p.worktree`).all()
      : this.db.query(`${sql} WHERE p.stream = ? ORDER BY p.worktree`).all(stream)) as any[]) {
      const isRef = (r.worktree as string).startsWith("refs/");
      (out[r.id] ??= []).push(isRef ? { top: "", branch: shortRef(r.worktree) } : { top: r.worktree, branch: r.branch ?? "" });
    }
    return out;
  }

  private revOf(stream: string): number {
    return ((this.db.query("SELECT rev FROM streams WHERE stream = ?").get(stream) as any)?.rev as number) ?? 0;
  }

  private maxSeq(): number {
    return ((this.db.query("SELECT seq FROM sqlite_sequence WHERE name = 'feed'").get() as any)?.seq as number) ?? 0;
  }

  /** Feed rows of a stream after `rev`, as data (what a stale --if-rev missed). No scan. */
  changesSince(stream: string, rev: number): ChangeSince[] {
    return (this.db.query(
      "SELECT f.seq, f.kind, f.actor, f.op, e.json FROM feed f LEFT JOIN events e ON e.id = f.event WHERE f.stream = ? AND f.seq > ? ORDER BY f.seq",
    ).all(stream, rev) as any[]).map((r) => ({
      rev: r.seq, actor: r.actor, op: r.op,
      summary: `${r.kind === "remove" ? "left the live view: " : ""}${r.json ? summarize(JSON.parse(r.json)) : ""}`,
    }));
  }

  private meta(key: string): string | undefined {
    return (this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?,?)", [key, value]);
  }

  private locked<T>(fn: () => T): T {
    this.changed.clear();
    let out: T;
    try {
      out = this.db.transaction(fn).immediate();
    } catch (e: any) {
      this.changed.clear();
      if (isBusy(e)) throw new LedgerBusy(`The write lock is held by another process; gave up after ${this.busyMs / 1000} s. Nothing was written; retry.`);
      throw e;
    }
    if (this.changed.size && this.onChange) {
      const streams = [...this.changed].sort();
      this.changed.clear();
      this.onChange(streams);
    }
    return out;
  }

  private tryLocked(fn: () => void): void {
    this.db.exec("PRAGMA busy_timeout = 0;");
    try { this.locked(fn); } catch (e: any) {
      if (!(e instanceof LedgerBusy)) throw e;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${this.busyMs};`);
    }
  }

  private snapshot<T>(fn: () => T): T {
    return this.db.transaction(fn).deferred();
  }
}

/** One-line summary of an event, for conflict messages and logs. */
export function describe(e: Partial<LedgerEvent>): string {
  const what = summarize(e);
  return `${e.actor ?? "?"} ${e.op ?? "?"}${what ? " " + what : ""}`;
}

/** What an event changed, without who or which op: `status="closed" +labels:ui`. */
export function summarize(e: Partial<LedgerEvent>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(e.set ?? {})) parts.push(`${k}=${JSON.stringify(v)}`);
  for (const [k, xs] of Object.entries(e.add ?? {})) for (const x of xs) parts.push(`+${k}:${x}`);
  for (const [k, xs] of Object.entries(e.remove ?? {})) for (const x of xs) parts.push(`-${k}:${x}`);
  if (e.bodyIs) parts.push(`${e.bodyIs} rewritten`);
  else if (e.body) parts.push(JSON.stringify(e.body.length > 120 ? e.body.slice(0, 120) + "…" : e.body));
  return parts.join(" ");
}

// ── Live database ─────────────────────────────────────────────────────────

function openLive(path: string, busyMs: number): Database {
  ensureDir(dirname(path));
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA busy_timeout = ${busyMs};`);
  retryBusy(() => {
    const mode = (db.query("PRAGMA journal_mode").get() as any).journal_mode;
    if (mode !== "wal") db.exec("PRAGMA journal_mode = WAL;");
  });
  // FULL: a committed batch must survive power loss, or recovery would undo it.
  db.exec("PRAGMA synchronous = FULL;");
  const found = userVersion(db);
  if (found > LIVE_SCHEMA) {
    db.close();
    // Rebuilding would make two tkt versions on one machine rebuild each other's store in turn.
    throw new LedgerError(`The live store ${path} was created by a newer tkt (store schema ${found}, this tkt knows ${LIVE_SCHEMA}). Upgrade tkt.`);
  }
  if (found !== LIVE_SCHEMA) {
    db.transaction(() => {
      if (userVersion(db) === LIVE_SCHEMA) return;
      let seq = 0;
      try { seq = (db.query("SELECT seq FROM sqlite_sequence WHERE name = 'feed'").get() as any)?.seq ?? 0; } catch {}
      for (const t of ["meta", "worktrees", "dirs", "events", "present", "streams", "feed", "refs"]) db.exec(`DROP TABLE IF EXISTS ${t}`);
      db.exec(DDL);
      // Keep feed positions (and so revs) increasing across rebuilds: an old rev never matches again.
      if (seq) db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('feed', ?)", [seq]);
      db.run("INSERT INTO meta (key, value) VALUES ('epoch', ?)", [randomBytes(4).toString("hex")]);
      db.exec(`PRAGMA user_version = ${LIVE_SCHEMA}`);
    }).immediate();
  }
  return db;
}

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as any).user_version;
}

function isBusy(e: any): boolean {
  return /SQLITE_BUSY|database is locked/i.test(`${e?.code} ${e?.message}`);
}

/** Switching a new file to WAL can fail with SQLITE_BUSY without consulting the busy handler. */
export function retryBusy(fn: () => void, timeoutMs = 15000): void {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 200)) {
    try { return fn(); } catch (e: any) {
      if (!isBusy(e) || Date.now() > deadline) throw e;
      Bun.sleepSync(delay + Math.random() * delay);
    }
  }
}

// ── Small fs helpers ──────────────────────────────────────────────────────

function subdirs(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch { return []; }
}

function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function fingerprint(dir: string): { fp: string; mtimeNs: bigint } | null {
  try {
    const st = statSync(dir, { bigint: true }) as any;
    return { fp: `${st.mtimeNs}:${st.ino}`, mtimeNs: st.mtimeNs as bigint };
  } catch {
    return null;
  }
}

/** realpath of the longest existing prefix (the ledger dir may not exist yet). */
function realish(p: string): string {
  if (existsSync(p)) return realpathSync(p);
  const up = dirname(p);
  return up === p ? p : join(realish(up), basename(p));
}
