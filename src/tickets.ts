import { readdirSync, statSync } from "fs";
import { join } from "path";
import { findRoot, loadConfig, workflowOf, type TktConfig, type Workflow } from "./config";
import { EXIT, TktError } from "./errors";
import { warn } from "./out";
import { renderTickets } from "./view";
import { EVENT_ID_RE, STREAM_RE, actorSlug, isoFromTs, newStreamId, type EventDraft } from "./ledger/event";
import type { Folded } from "./ledger/fold";
import type { Worktree } from "./ledger/git";
import {
  Ledger, LedgerBusy, LedgerConflict, LedgerError, type ChangeSince, type Changes, type Conditions, type FeedRow, type Scope, type StreamView,
} from "./ledger/ledger";

// ── Tickets on the ledger (docs/tkt-v2-spec.md §2) ────────────────────────
//
// A ticket is a ledger stream. Scalar fields are registers (`set`), labels
// and depends_on are sets, the description is the body of a `body_is:
// description` event, and every other event with a body is a comment.
// The JSON shapes below are part of the factory contract (§5.3): add fields
// freely, never change or remove one without bumping CONTRACT.

export const VERSION = "2.0.0-dev";
export const CONTRACT = 1;

export const SCALAR_FIELDS = [
  "title", "type", "status", "severity", "priority", "component", "assignee", "reporter", "environment",
  "affected_version", "reproducible", "repro_rate", "date_observed", "screenshot", "logfile",
] as const;
export const SET_FIELDS = ["labels", "depends_on"] as const;
/** Always present in `fields`, even if never written. */
const CORE_FIELDS = ["title", "type", "status", "severity", "priority", "component", "assignee", "reporter", "description"];

const ENUMS: Record<string, keyof TktConfig> = {
  status: "statuses", severity: "severities", priority: "priorities",
  component: "components", type: "types", environment: "environments", labels: "labels",
};

export interface Provenance { event: string; actor: string; at: string; branches: string[]; here: boolean }
export interface Alternative { value: string; actor: string; event: string; branches: string[] }
export interface TicketComment { event: string; actor: string; at: string; body: string; branches: string[]; here: boolean }

export interface Ticket {
  id: string;
  rev: number;
  scope: Scope;
  fields: Record<string, string>;
  sets: Record<string, string[]>;
  reporter: string;
  created_at: string;
  updated_at: string;
  written_by: Record<string, Provenance>;
  conflicts: Record<string, Alternative[]>;
  comments: TicketComment[];
  warnings: string[];
}

export interface ListItem {
  id: string;
  rev: number;
  fields: Record<string, string>;
  sets: Record<string, string[]>;
  conflicts: string[];
  unmerged: boolean;
  created_at: string;
  updated_at: string;
}

export interface WriteResult { id: string; rev: number; event: string | null; path: string | null; changed: boolean }

export interface LogEntry {
  event: string; at: string; actor: string; op: string; parents: string[];
  set: Record<string, string>; add: Record<string, string[]>; remove: Record<string, string[]>;
  body: string; body_is?: string; branches: string[]; here: boolean;
}

export interface ChangeRow { seq: number; at: string; ticket: string; event: string; kind: "add" | "remove"; actor: string | null; op: string | null; branch: string }

export interface NewTicket { fields: Record<string, string>; sets: Record<string, string[]>; description: string }
export interface Change {
  set?: Record<string, string>;
  /** Full new contents of set fields; turned into add/remove against what was read. */
  sets?: Record<string, string[]>;
  /** Elements to add to / remove from set fields, leaving all others alone. */
  add?: Record<string, string[]>;
  remove?: Record<string, string[]>;
  description?: string;
}

export class Tickets {
  readonly root: string;
  readonly dir: string;
  readonly cfg: TktConfig;
  readonly wf: Workflow;
  readonly ledger: Ledger;
  readonly actor: string;

  static open(opts: { root?: string; allowV1?: boolean; onChange?: (streams: string[]) => void } = {}): Tickets {
    return new Tickets(opts);
  }

  private constructor(opts: { root?: string; allowV1?: boolean; onChange?: (streams: string[]) => void }) {
    try {
      this.root = opts.root ?? findRoot();
      this.cfg = loadConfig(this.root);
      this.wf = workflowOf(this.cfg);
    } catch (e: any) {
      throw new TktError(e.message);
    }
    this.dir = join(this.root, ".tickets");
    if (!opts.allowV1) {
      const v1 = v1TicketFiles(this.dir);
      if (v1.length) {
        throw new TktError(`This repository has ${v1.length} ticket file(s) in the v1 format (e.g. ${v1[0]}). Run: tkt migrate`);
      }
    }
    const raw = process.env.TKT_ACTOR?.trim() ?? "";
    this.actor = actorSlug(raw || process.env.USER || "unknown");
    const busy = Number(process.env.TKT_BUSY_TIMEOUT_MS);
    this.ledger = guard(() => Ledger.open({
      dir: this.dir, actor: this.actor, onWarning: warn,
      onChange: (streams) => { this.render(streams); opts.onChange?.(streams); },
      ...(busy > 0 ? { busyTimeoutMs: busy } : {}),
    }));
  }

  close(): void {
    this.ledger.close();
  }

  /** Actor for writes made inside withActor (the web server's per-request actor). */
  private writeAs: string | null = null;

  /** Run fn with writes recorded as `actor` (null: this process's actor). */
  withActor<T>(actor: string | null, fn: () => T): T {
    const prev = this.writeAs;
    this.writeAs = actor ? actorSlug(actor) : null;
    try {
      return fn();
    } finally {
      this.writeAs = prev;
    }
  }

  /** Who the next write is recorded as. */
  get writer(): string {
    return this.writeAs ?? this.actor;
  }

  private append(stream: string, draft: EventDraft, cond: Conditions = {}) {
    return this.writeAs
      ? this.ledger.appendAs(stream, draft, { actor: this.writeAs, at: Date.now() }, cond)
      : this.ledger.append(stream, draft, cond);
  }

  /** Conditions of a write that turned out to have nothing to write: same answers as the ledger's. */
  private checkConditions(t: Ticket, cond: Conditions): void {
    checkConditionsOf(t, cond, (rev) => this.ledger.changesSince(t.id, rev));
  }

  private pending = new Set<string>();
  private rendering = false;

  /** Keep .tickets/.view in step with the live index (called after every committed change). */
  private render(streams: string[]): void {
    for (const s of streams) this.pending.add(s);
    if (this.rendering) return;
    this.rendering = true;
    try {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        renderTickets(this, batch);
      }
    } finally {
      this.rendering = false;
    }
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  get(id: string, scope: Scope = "live"): Ticket | null {
    checkId(id);
    const v = guard(() => this.ledger.read(id, { scope }));
    return v ? this.toTicket(v) : null;
  }

  mustGet(id: string, scope: Scope = "live"): Ticket {
    const t = this.get(id, scope);
    if (!t) throw new TktError(`Ticket ${id} not found${scope === "branch" ? " on this branch" : ""}.`);
    return t;
  }

  /** Every ticket with full detail (one scan). */
  all(scope: Scope = "live"): Ticket[] {
    return guard(() => this.ledger.readAll({ scope })).map((v) => this.toTicket(v));
  }

  /** Every ticket with its full history (one scan). */
  history(scope: Scope = "live"): { ticket: Ticket; log: LogEntry[] }[] {
    return guard(() => this.ledger.readAll({ scope })).map((v) => ({ ticket: this.toTicket(v), log: this.logOf(v) }));
  }

  list(scope: Scope = "live"): ListItem[] {
    const unmerged = scope === "live" ? guard(() => this.ledger.unmergedStreams()) : new Set<string>();
    return guard(() => this.ledger.list({ scope })).map((s) => listItem(s, unmerged.has(s.stream)));
  }

  /** Tickets someone could start now: claimable, unassigned, not conflicted, every dependency done. */
  ready(items: ListItem[]): ListItem[] {
    const status = new Map(items.map((t) => [t.id, t.fields.status ?? ""]));
    return items.filter((t) =>
      this.wf.claimable.includes(t.fields.status ?? "") && !t.fields.assignee &&
      !t.conflicts.includes("status") && !t.conflicts.includes("assignee") &&
      (t.sets.depends_on ?? []).every((d) => this.wf.done.includes(status.get(d) ?? "\0")));
  }

  log(id: string, scope: Scope = "live"): LogEntry[] {
    checkId(id);
    const v = guard(() => this.ledger.read(id, { scope }));
    if (!v) throw new TktError(`Ticket ${id} not found.`);
    return this.logOf(v);
  }

  private logOf(v: StreamView): LogEntry[] {
    return v.events.map((e) => ({
      event: e.id, at: isoFromTs(e.ts), actor: e.actor, op: e.op, parents: e.parents,
      set: e.set, add: e.add, remove: e.remove, body: e.body, ...(e.bodyIs ? { body_is: e.bodyIs } : {}),
      branches: this.branchesOf(v, e.id), here: this.isHere(v, e.id),
    }));
  }

  /** Feed rows after `since`; without it, the latest `limit` rows and the current cursor. */
  changes(since: string | undefined, limit: number, ticket?: string): { cursor: string; reset: boolean; rows: ChangeRow[] } {
    const c: Changes = guard(() => this.ledger.changes(since, limit, ticket, true));
    const branchOf = new Map(this.ledger.worktrees().map((w) => [w.top, w.branch]));
    return {
      cursor: c.cursor, reset: c.reset,
      rows: c.rows.map((r: FeedRow) => ({
        seq: r.seq, at: r.at, ticket: r.stream, event: r.event, kind: r.kind, actor: r.actor, op: r.op,
        branch: !r.worktree ? "" : r.worktree.startsWith("refs/") ? r.worktree.replace(/^refs\/(heads|remotes)\//, "") : branchOf.get(r.worktree) ?? "",
      })),
    };
  }

  async wait(cursor: string, seconds: number): Promise<boolean> {
    return guardAsync(() => this.ledger.wait(cursor, seconds * 1000));
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  create(t: NewTicket): WriteResult {
    this.checkActor();
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(t.fields)) if (v !== "") set[k] = this.canonical(k, v);
    const add: Record<string, string[]> = {};
    for (const [k, xs] of Object.entries(t.sets)) {
      const vals = this.canonicalSet(k, xs);
      if (vals.length) add[k] = vals;
    }
    if (add.depends_on) this.checkDependencies("", add.depends_on);
    const draft: EventDraft = { op: "create", set, add, bodyIs: "description", body: t.description };
    for (let attempt = 0; ; attempt++) {
      const id = newStreamId();
      try {
        return written(guard(() => this.append(id, draft, { create: true })));
      } catch (e) {
        if (!(e instanceof TktError && e.code === EXIT.CONFLICT) || attempt >= 5) throw e;
      }
    }
  }

  update(id: string, ch: Change, cond: Conditions = {}): WriteResult {
    this.checkActor();
    const cur = this.mustGet(id);
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(ch.set ?? {})) {
      const val = this.canonical(k, v);
      if (cur.fields[k] !== val || cur.conflicts[k]) set[k] = val;
    }
    const add: Record<string, string[]> = {}, remove: Record<string, string[]> = {};
    for (const [k, xs] of Object.entries(ch.sets ?? {})) {
      const want = this.canonicalSet(k, xs);
      const have = cur.sets[k] ?? [];
      const a = want.filter((x) => !have.includes(x)), r = have.filter((x) => !want.includes(x));
      if (a.length) add[k] = a;
      if (r.length) remove[k] = r;
      if (k === "depends_on" && a.length) this.checkDependencies(id, a);
    }
    for (const [k, xs] of Object.entries(ch.add ?? {})) {
      if (ch.sets?.[k]) throw new TktError(`${k}: give either the whole list or elements to add/remove, not both.`);
      const have = cur.sets[k] ?? [];
      const a = this.canonicalSet(k, xs).filter((x) => !have.includes(x));
      if (a.length) add[k] = a;
      if (k === "depends_on" && a.length) this.checkDependencies(id, a);
    }
    for (const [k, xs] of Object.entries(ch.remove ?? {})) {
      if (ch.sets?.[k]) throw new TktError(`${k}: give either the whole list or elements to add/remove, not both.`);
      this.canonicalSet(k, []); // known set field?
      // Match what is there, case-insensitively: a value the config no longer lists can still be removed.
      const have = cur.sets[k] ?? [];
      const r = [...new Set(xs.map((x) => x.trim().toLowerCase()).filter(Boolean))]
        .map((x) => have.find((h) => h.toLowerCase() === x)).filter((x): x is string => x !== undefined);
      if (r.some((x) => add[k]?.includes(x))) throw new TktError(`${k}: a value cannot be both added and removed.`);
      if (r.length) remove[k] = r;
    }
    const draft: EventDraft = { op: "update", set, add, remove };
    if (ch.description !== undefined && (ch.description !== cur.fields.description || cur.conflicts.description)) {
      draft.bodyIs = "description";
      draft.body = ch.description;
    }
    const nothing = !Object.keys(set).length && !Object.keys(add).length && !Object.keys(remove).length && draft.bodyIs === undefined;
    if (nothing) {
      // Nothing to write, so no lock is needed; still report a failed condition,
      // so that "no change" never hides that the ticket moved on.
      this.checkConditions(cur, cond);
      return { id, rev: cur.rev, event: null, path: null, changed: false };
    }
    return written(guard(() => this.append(id, draft, cond)));
  }

  comment(id: string, body: string): WriteResult {
    this.checkActor();
    checkId(id);
    if (!body.trim()) throw new TktError("A comment needs some text.");
    return written(guard(() => this.append(id, { op: "comment", body })));
  }

  /** Assign to the caller and set workflow.claimed. Idempotent for the current holder. */
  claim(id: string, opts: { from?: string; ifRev?: number } = {}): WriteResult {
    this.checkActor();
    const cur = this.mustGet(id);
    const from = opts.from === undefined ? undefined : actorSlug(opts.from);
    if (cur.fields.assignee === this.writer && !cur.conflicts.assignee && opts.ifRev === undefined) {
      return { id, rev: cur.rev, event: null, path: null, changed: false };
    }
    const cond: Conditions = {
      ifFields: from !== undefined ? { assignee: from } : { assignee: "", status: this.wf.claimable },
      ...(opts.ifRev !== undefined ? { ifRev: opts.ifRev } : {}),
    };
    try {
      return written(guard(() => this.append(id, { op: "claim", set: { assignee: this.writer, status: this.wf.claimed } }, cond)));
    } catch (e) {
      // A retry after an unknown outcome: if it is ours now, the claim did happen.
      if (e instanceof TktError && e.code === EXIT.CONFLICT && opts.ifRev === undefined) {
        const now = this.mustGet(id);
        if (now.fields.assignee === this.writer && !now.conflicts.assignee) return { id, rev: now.rev, event: null, path: null, changed: false };
      }
      throw e;
    }
  }

  /** Clear the assignee and set workflow.released, if held by the caller (or `from`). */
  release(id: string, opts: { from?: string } = {}): WriteResult {
    this.checkActor();
    checkId(id);
    const holder = opts.from === undefined ? this.writer : actorSlug(opts.from);
    return written(guard(() => this.append(id,
      { op: "release", set: { assignee: "", status: this.wf.released } }, { ifFields: { assignee: holder } })));
  }

  // ── Validation ──────────────────────────────────────────────────────────

  /** Canonical spelling of a field value; throws on unknown fields and values. */
  canonical(field: string, value: string): string {
    if (field === "description") return value;
    if (!(SCALAR_FIELDS as readonly string[]).includes(field)) {
      throw new TktError(`Unknown field "${field}". Fields: ${[...SCALAR_FIELDS, ...SET_FIELDS, "description"].join(", ")}`);
    }
    if (field === "assignee" || field === "reporter") return value === "" ? "" : actorSlug(value);
    if (field === "reproducible") {
      if (/^(?:true|yes|on|1)$/i.test(value)) return "true";
      if (/^(?:false|no|off|0|)$/i.test(value)) return "false";
      throw new TktError(`Invalid reproducible "${value}". Use true or false.`);
    }
    if (field === "repro_rate") {
      const n = Number(value.replace(",", "."));
      if (value !== "" && !Number.isFinite(n)) throw new TktError(`Invalid repro_rate "${value}". Use a number.`);
      return value === "" ? "" : String(n);
    }
    const key = ENUMS[field];
    if (!key || value === "") return value;
    const allowed = (this.cfg[key] as string[] | undefined) ?? [];
    const hit = allowed.find((a) => a.toLowerCase() === value.toLowerCase());
    if (hit === undefined) throw new TktError(`Invalid ${field} "${value}". Allowed: ${allowed.join(", ")}`);
    return hit;
  }

  canonicalSet(field: string, values: string[]): string[] {
    if (!(SET_FIELDS as readonly string[]).includes(field)) throw new TktError(`Unknown list field "${field}".`);
    const out: string[] = [];
    for (const raw of values.map((v) => v.trim()).filter(Boolean)) {
      let v = raw;
      if (field === "labels") {
        const allowed = this.cfg.labels ?? [];
        const hit = allowed.find((a) => a.toLowerCase() === raw.toLowerCase());
        if (hit === undefined) throw new TktError(`Invalid label "${raw}". Allowed: ${allowed.join(", ")}`);
        v = hit;
      } else if (!STREAM_RE.test(raw)) {
        throw new TktError(`Invalid ticket id "${raw}" in depends_on.`);
      }
      if (!out.includes(v)) out.push(v);
    }
    return out;
  }

  private checkDependencies(id: string, deps: string[]): void {
    for (const d of deps) {
      if (d === id) throw new TktError(`${id} cannot depend on itself.`);
      if (!this.get(d)) throw new TktError(`depends_on: ticket ${d} not found.`);
    }
  }

  private checkActor(): void {
    if (this.wf.require_actor && !this.writeAs && !process.env.TKT_ACTOR?.trim()) {
      throw new TktError("TKT_ACTOR is not set, and this project requires it (workflow.require_actor). Set a unique name per agent.");
    }
  }

  // ── Views ───────────────────────────────────────────────────────────────

  /** A ledger view as a ticket; `here` is relative to the checkout `top` (default: this one). */
  ticketOf(v: StreamView, top = this.ledger.top): Ticket {
    return this.toTicket(v, top);
  }

  private toTicket(v: StreamView, top = this.ledger.top): Ticket {
    const byId = new Map(v.events.map((e) => [e.id, e]));
    const fields: Record<string, string> = {};
    for (const f of CORE_FIELDS) fields[f] = "";
    const written_by: Record<string, Provenance> = {};
    const conflicts: Record<string, Alternative[]> = {};
    for (const [f, reg] of Object.entries(v.fields)) {
      fields[f] = reg.value;
      const e = byId.get(reg.by);
      written_by[f] = { event: reg.by, actor: e?.actor ?? actorOf(reg.by), at: atOf(reg.by), branches: this.branchesOf(v, reg.by), here: this.isHere(v, reg.by, top) };
      if (reg.alternatives) {
        conflicts[f] = [{ value: reg.value, by: reg.by }, ...reg.alternatives].map((a) => ({
          value: a.value, actor: byId.get(a.by)?.actor ?? actorOf(a.by), event: a.by, branches: this.branchesOf(v, a.by),
        }));
      }
    }
    const sets: Record<string, string[]> = { labels: [], depends_on: [], ...v.sets };
    const ts = v.events.map((e) => e.ts).sort();
    const comments = v.events.filter((e) => e.body && !e.bodyIs).map((e) => ({
      event: e.id, actor: e.actor, at: isoFromTs(e.ts), body: e.body, branches: this.branchesOf(v, e.id), here: this.isHere(v, e.id, top),
    }));
    return {
      id: v.stream, rev: v.rev, scope: v.scope, fields, sets,
      reporter: fields.reporter || (v.events[0]?.actor ?? ""),
      created_at: ts.length ? isoFromTs(ts[0]!) : "", updated_at: ts.length ? isoFromTs(ts[ts.length - 1]!) : "",
      written_by, conflicts, comments,
      warnings: [...v.warnings, ...(v.missing.length ? [`${v.missing.length} parent event(s) not present here (from branches not merged or deleted)`] : [])],
    };
  }

  private branchesOf(v: StreamView, id: string): string[] {
    return [...new Set((v.where[id] ?? []).map((w: Worktree) => w.branch || "(unknown)"))];
  }

  private isHere(v: StreamView, id: string, top = this.ledger.top): boolean {
    return (v.where[id] ?? []).some((w) => w.top === top);
  }
}

function listItem(s: Folded & { rev: number }, unmerged: boolean): ListItem {
  const fields: Record<string, string> = {};
  for (const f of CORE_FIELDS) if (f !== "description") fields[f] = "";
  for (const [f, reg] of Object.entries(s.fields)) if (f !== "description") fields[f] = reg.value;
  const headTs = s.heads.map(atOf).sort();
  return {
    id: s.stream, rev: s.rev, fields, sets: { labels: [], depends_on: [], ...s.sets },
    conflicts: s.conflicts, unmerged, created_at: s.first ? atOf(s.first) : "", updated_at: headTs[headTs.length - 1] ?? "",
  };
}

export function fieldOf(t: { fields: Record<string, string>; sets: Record<string, string[]> }, f: string): string {
  return f in t.sets ? t.sets[f]!.join(",") : t.fields[f] ?? "";
}

/** v1 ticket files: .tickets/<shard>/<id>.md (v2 keeps events one level deeper). */
export function v1TicketFiles(ticketsDir: string): string[] {
  const out: string[] = [];
  let shards: string[] = [];
  try { shards = readdirSync(ticketsDir); } catch { return out; }
  for (const s of shards) {
    if (s === "templates" || s.startsWith(".")) continue;
    const d = join(ticketsDir, s);
    try { if (!statSync(d).isDirectory()) continue; } catch { continue; }
    for (const f of readdirSync(d)) {
      if (!f.endsWith(".md") || f.startsWith(".")) continue;
      try { if (statSync(join(d, f)).isFile()) out.push(join(s, f)); } catch {}
    }
  }
  return out.sort();
}

function checkConditionsOf(t: Ticket, cond: Conditions, since: (rev: number) => ChangeSince[]): void {
  const problems: string[] = [];
  let changes: ChangeSince[] = [];
  if (cond.ifRev !== undefined && t.rev !== cond.ifRev) {
    changes = since(cond.ifRev);
    problems.push(`${t.id} is at rev ${t.rev}, you expected rev ${cond.ifRev}.` +
      (changes.length ? "\nChanges since then:\n" + changes.map((x) => `  rev ${x.rev}: ${x.actor ?? "?"} ${x.op ?? "?"} ${x.summary}`.trimEnd()).join("\n") : ""));
  }
  for (const [f, want] of Object.entries(cond.ifFields ?? {})) {
    const wants = Array.isArray(want) ? want : [want];
    if (t.conflicts[f]) problems.push(`${t.id}: ${f} is conflicted; resolve it before a conditional write.`);
    else if (!wants.includes(fieldOf(t, f))) problems.push(`${t.id}: ${f} is "${fieldOf(t, f)}", you expected ${wants.map((w) => `"${w}"`).join(" or ")}.`);
  }
  if (problems.length) throw new TktError(`Conflict: ${problems.join("\n")}`, EXIT.CONFLICT, changes);
}

function written(a: { stream: string; id: string; path: string; rev: number }): WriteResult {
  return { id: a.stream, rev: a.rev, event: a.id, path: a.path, changed: true };
}

function checkId(id: string): void {
  if (!id || !STREAM_RE.test(id)) throw new TktError(`Invalid ticket id "${id ?? ""}".`);
}

function actorOf(eventId: string): string {
  return EVENT_ID_RE.exec(eventId)?.[2] ?? "";
}

function atOf(eventId: string): string {
  const ts = EVENT_ID_RE.exec(eventId)?.[1];
  return ts ? isoFromTs(ts) : "";
}

/** Ledger errors → TktError with the same exit code (3 conflict, 5 busy, 1 other). */
export function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw convert(e);
  }
}

async function guardAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw convert(e);
  }
}

function convert(e: unknown): unknown {
  if (e instanceof LedgerConflict) return new TktError(e.message, EXIT.CONFLICT, e.changes);
  if (e instanceof LedgerBusy) return new TktError(e.message, EXIT.BUSY);
  if (e instanceof LedgerError) return new TktError(e.message.replace(/ not found$/, " not found."), e.code);
  return e;
}
