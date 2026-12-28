import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { EXIT, TktError } from "./errors";
import { EVENT_ID_RE, isoFromTs, type EventDraft, type LedgerEvent } from "./ledger/event";
import { Ledger, type BatchItem, type Scope, type StreamView } from "./ledger/ledger";
import { warn } from "./out";
import { guard, type ListItem, type Tickets } from "./tickets";
// @ts-ignore: text imports, embedded in the compiled binary
import FEATURE from "./shapes/feature.json" with { type: "text" };
// @ts-ignore
import INVESTIGATION from "./shapes/investigation.json" with { type: "text" };
// @ts-ignore
import MIGRATION from "./shapes/migration.json" with { type: "text" };

// Workstreams and journals (docs/workstreams-design.md). A workstream is a
// name with a state (one JSON document, updated by JSON merge patches), a
// ticket set, and a journal (numbered, immutable JSON entries). They live in a
// second ledger rooted at .tickets/ws/: stream s.<name> holds the state and the
// ticket set, stream j.<name> the journal. Committed like tickets, merged like
// tickets, with the same live view, lock and branch scope.
//
// State fold (§6.4): every leaf of a patch (a scalar or an array, at a path) is
// a register. A write at a path supersedes the writes at or below that path
// that it descends from; an object in a patch supersedes only an earlier
// scalar or delete at its own path; null deletes. What nobody superseded is the
// frontier, and several different outcomes at one path are a conflict (the
// latest is shown). The result depends only on which events are present.
//
// Shapes (§4.6): optional JSON Schema (a subset) in .tickets/shapes/<name>.json,
// or built in. A shape requires keys; keys it does not list stay free.

export const WS_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const TICKET_ID_RE = /\b\d{8}-[0-9a-f]{4,8}\b/g;
const KIND_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const RESERVED_STATE = ["title", "status", "summary", "shape"];
const HIDDEN_STATUS = ["done", "dropped"];
export const LIMITS = { stateWarn: 8 << 10, stateMax: 64 << 10, entryWarn: 4 << 10, entryMax: 32 << 10 };
const RECORD_KEYS = ["state", "entry", "tickets", "if_rev"];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

export interface Who { at: string; by: string; event: string }
export interface LeafConflict { path: string; values: { value: Json | "(deleted)" | "(object)"; by: string; at: string; event: string }[] }
export interface WsTicket { id: string; title: string; status: string; severity: string; priority: string; assignee: string; done: boolean; found: boolean }
export interface Headline { name: string; n: number; at: string; actor: string; kind: string; title: string }
export interface Entry extends Headline { entry: Obj; event: string; tickets: string[] }
export interface Progress { total: number; done: number; not_done: number; by_status: Record<string, number> }

export interface WsView {
  name: string;
  scope: Scope;
  title: string;
  status: string;
  summary: string;
  shape: { name: string; check: Check; display?: Display } | null;
  state: Obj;
  rev: number | null;
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  sections: Record<string, Who>;
  conflicts: LeafConflict[];
  tickets: WsTicket[];
  progress: Progress;
  journal: { count: number; last: Headline[] };
  state_bytes: number;
  shape_problems: string[];
  warnings: string[];
}

export interface WsSummary {
  name: string; title: string; status: string; summary: string; shape: string | null;
  rev: number | null; updated_at: string; updated_by: string;
  progress: Progress; journal: { count: number; last: Headline | null }; state_bytes: number; conflicts: number;
  tickets: string[];
}

export interface RecordRequest { state?: Obj; entry?: Obj; tickets?: { add?: string[]; remove?: string[] }; if_rev?: number }
export interface RecordResult {
  name: string; written: boolean; rev: number | null; n: number | null; state_bytes: number;
  progress: Progress; conflicts: string[]; shape: string | null; warnings: string[];
}

export interface StateChange { event: string; at: string; actor: string; op: string; patch: Obj | null; add: string[]; remove: string[] }

export interface JournalQuery {
  n?: number; from?: number; to?: number; last?: number; after?: number;
  since?: string; until?: string; kind?: string; grep?: string; full?: boolean;
}

export type Check = "guide" | "warn" | "enforce";
export interface Shape { name: string; source: "built-in" | "project"; description: string; check: Check; state?: Schema; kinds?: Record<string, Schema>; example?: Obj; entry_examples?: Record<string, Obj>; display?: Display; file: Obj }

/**
 * How the web page draws workstreams that follow a shape. Every hint is optional; the page's own
 * heuristics fill whatever a shape leaves out. Checked when the shape is loaded.
 */
export interface Display {
  /** Per top-level key of the state, in the order the page shows them (keys not listed follow). */
  sections?: Record<string, { view?: DisplayView; title?: string; status?: string; place?: "main" | "side" }>;
  /** Extra status words and their colour: done (green), active (blue), todo (grey), waiting (amber), failed (red), dropped (struck through). */
  statuses?: Record<string, DisplayTone>;
  /** A colour per journal kind. */
  kinds?: Record<string, DisplayColor>;
}
export const DISPLAY_VIEWS = ["steps", "list", "table", "checklist", "bullets", "links", "fields", "text"] as const;
export const DISPLAY_TONES = ["done", "active", "todo", "waiting", "failed", "dropped"] as const;
export const DISPLAY_COLORS = ["blue", "purple", "green", "amber", "red", "grey", "teal", "pink"] as const;
export type DisplayView = (typeof DISPLAY_VIEWS)[number];
export type DisplayTone = (typeof DISPLAY_TONES)[number];
export type DisplayColor = (typeof DISPLAY_COLORS)[number];

/** The display block of a shape file, checked: an error names the first thing wrong. */
function displayOf(raw: Json | undefined, where: string): Display {
  const bad = (what: string) => new TktError(`${where}: display${what}`);
  const oneOf = (v: unknown, allowed: readonly string[], at: string) => {
    if (typeof v !== "string" || !allowed.includes(v)) throw bad(`${at} must be one of ${allowed.join(", ")}, not ${JSON.stringify(v)}.`);
  };
  const keys = (o: Obj, allowed: string[], at: string) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`${at}: unknown key "${k}" (known: ${allowed.join(", ")}).`);
  };
  if (!isObj(raw)) throw bad(" must be an object.");
  keys(raw, ["sections", "statuses", "kinds"], "");
  const out: Display = {};
  if (raw.sections !== undefined) {
    if (!isObj(raw.sections)) throw bad(".sections must map each top-level key of the state to its hints.");
    out.sections = {};
    for (const [k, h] of Object.entries(raw.sections)) {
      const at = `.sections.${k}`;
      if (!isObj(h)) throw bad(`${at} must be an object.`);
      keys(h, ["view", "title", "status", "place"], at);
      if (h.view !== undefined) oneOf(h.view, DISPLAY_VIEWS, `${at}.view`);
      if (h.place !== undefined) oneOf(h.place, ["main", "side"], `${at}.place`);
      for (const f of ["title", "status"] as const) if (h[f] !== undefined && typeof h[f] !== "string") throw bad(`${at}.${f} must name a key of the section's items.`);
      out.sections[k] = h as NonNullable<Display["sections"]>[string];
    }
  }
  if (raw.statuses !== undefined) {
    if (!isObj(raw.statuses)) throw bad(".statuses must map status words to a colour name.");
    for (const [k, v] of Object.entries(raw.statuses)) oneOf(v, DISPLAY_TONES, `.statuses.${k}`);
    out.statuses = raw.statuses as Display["statuses"];
  }
  if (raw.kinds !== undefined) {
    if (!isObj(raw.kinds)) throw bad(".kinds must map journal kinds to a colour.");
    for (const [k, v] of Object.entries(raw.kinds)) oneOf(v, DISPLAY_COLORS, `.kinds.${k}`);
    out.kinds = raw.kinds as Display["kinds"];
  }
  return out;
}
export interface ShapeInfo { name: string; source: Shape["source"]; check: Check; description: string; kinds: string[] }
type Schema = { [k: string]: any } | boolean;

const asText = (x: unknown): string => (typeof x === "string" ? x : JSON.stringify(x));
const BUILT_IN_SHAPES: Record<string, string> = { feature: asText(FEATURE), investigation: asText(INVESTIGATION), migration: asText(MIGRATION) };

/** A workstream name, lower-cased: letters, digits, "-" and "_". */
export function wsName(name: string): string {
  const n = (name ?? "").trim().toLowerCase();
  if (!WS_RE.test(n)) throw new TktError(`Workstream name "${name}" may only have letters, digits, "-" and "_" (at most 64, starting with a letter or digit).`);
  return n;
}

export class Workstreams {
  readonly ledger: Ledger;

  constructor(readonly t: Tickets) {
    const busy = Number(process.env.TKT_BUSY_TIMEOUT_MS);
    this.ledger = guard(() => Ledger.open({ dir: join(t.dir, "ws"), actor: t.actor, onWarning: warn, ...(busy > 0 ? { busyTimeoutMs: busy } : {}) }));
  }

  close(): void {
    this.ledger.close();
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  /** Every workstream (and journal-only name), most recently changed first. Done and dropped ones only with all. */
  list(scope: Scope = "live", all = false): WsSummary[] {
    const views = guard(() => this.ledger.readAll({ scope }));
    const by = new Map<string, { s?: StreamView; j?: StreamView }>();
    for (const v of views) {
      const m = /^([sj])\.(.+)$/.exec(v.stream);
      if (!m || !WS_RE.test(m[2]!)) continue;
      const e = by.get(m[2]!) ?? by.set(m[2]!, {}).get(m[2]!)!;
      if (m[1] === "s") e.s = v; else e.j = v;
    }
    const items = this.ticketMap(scope);
    const out: WsSummary[] = [];
    for (const [name, { s, j }] of by) {
      const st = s ? foldState(s.events) : null;
      const entries = j ? entriesOf(name, j.events) : [];
      const last = entries.at(-1) ?? null;
      const status = str(st?.state.status);
      if (!all && HIDDEN_STATUS.includes(status.toLowerCase())) continue;
      const times = [st?.updated, last ? { at: last.at, by: last.actor } : undefined].filter(Boolean) as { at: string; by: string }[];
      const latest = times.sort((a, b) => (a.at < b.at ? 1 : -1))[0];
      out.push({
        name, title: str(st?.state.title), status, summary: str(st?.state.summary), shape: str(st?.state.shape) || null,
        rev: s ? s.rev : null, updated_at: latest?.at ?? "", updated_by: latest?.by ?? "",
        progress: progressOf((s?.sets.tickets ?? []).map((id) => this.ticketOf(id, items))),
        journal: { count: entries.length, last: last ? headline(last) : null },
        state_bytes: st ? bytes(st.state) : 0, conflicts: st?.conflicts.length ?? 0,
        tickets: [...(s?.sets.tickets ?? [])],
      });
    }
    return out.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.name.localeCompare(b.name)));
  }

  /** One workstream: state, tickets with live status, journal headlines. Null if the name has neither state nor journal. */
  get(name: string, scope: Scope = "live"): WsView | null {
    name = wsName(name);
    const s = guard(() => this.ledger.read(`s.${name}`, { scope }));
    const j = guard(() => this.ledger.read(`j.${name}`, { scope }));
    if (!s && !j) return null;
    const st = s ? foldState(s.events) : null;
    const entries = j ? entriesOf(name, j.events) : [];
    const items = this.ticketMap(scope);
    const tickets = (s?.sets.tickets ?? []).map((id) => this.ticketOf(id, items))
      .sort((a, b) => Number(a.done) - Number(b.done) || a.id.localeCompare(b.id));
    const state = st?.state ?? {};
    const shape = this.shapeFor(state);
    const problems = shape && shape.check !== "guide" && st ? checkSchema(shape.state, state, "") : [];
    return {
      name, scope, title: str(state.title), status: str(state.status), summary: str(state.summary),
      shape: shape ? { name: shape.name, check: shape.check, ...(shape.display ? { display: shape.display } : {}) } : null,
      state, rev: s ? s.rev : null,
      created_at: st?.created.at ?? "", created_by: st?.created.by ?? "",
      updated_at: st?.updated.at ?? "", updated_by: st?.updated.by ?? "",
      sections: st?.sections ?? {}, conflicts: st?.conflicts ?? [],
      tickets, progress: progressOf(tickets),
      journal: { count: entries.length, last: entries.slice(-3).map(headline) },
      state_bytes: bytes(state), shape_problems: problems,
      warnings: [...(st?.warnings ?? []), ...(s?.warnings ?? []), ...(j?.warnings ?? [])],
    };
  }

  mustGet(name: string, scope: Scope = "live"): WsView {
    const v = this.get(name, scope);
    if (v) return v;
    const names = this.list(scope, true).map((w) => w.name);
    throw new TktError(`No workstream ${wsName(name)}${scope === "branch" ? " on this branch" : ""}.${names.length ? ` Workstreams: ${names.join(", ")}.` : " Start one with: tkt record NAME --stdin"}`);
  }

  /** The state's history: every patch and ticket change, oldest first. */
  log(name: string, scope: Scope = "live", since?: string): StateChange[] {
    name = wsName(name);
    const s = guard(() => this.ledger.read(`s.${name}`, { scope }));
    if (!s) {
      this.mustGet(name, scope);
      return [];
    }
    const from = since ? timeOf(since, "since", false) : -Infinity;
    return s.events.filter((e) => Date.parse(isoFromTs(e.ts)) >= from).map((e) => ({
      event: e.id, at: isoFromTs(e.ts), actor: e.actor, op: e.op, patch: patchOf(e).patch,
      add: e.add.tickets ?? [], remove: e.remove.tickets ?? [],
    }));
  }

  /** Journal entries in order (oldest first), filtered. Without a name: every journal. */
  journal(name: string | undefined, q: JournalQuery = {}, scope: Scope = "live"): Entry[] {
    let entries: Entry[];
    if (name !== undefined) {
      name = wsName(name);
      const j = guard(() => this.ledger.read(`j.${name}`, { scope }));
      if (!j) this.mustGet(name, scope);
      entries = j ? entriesOf(name, j.events) : [];
    } else {
      entries = guard(() => this.ledger.readAll({ scope }))
        .filter((v) => /^j\./.test(v.stream) && WS_RE.test(v.stream.slice(2)))
        .flatMap((v) => entriesOf(v.stream.slice(2), v.events))
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.name.localeCompare(b.name) || a.n - b.n));
    }
    const since = q.since ? timeOf(q.since, "since", false) : -Infinity;
    const until = q.until ? timeOf(q.until, "until", true) : Infinity;
    const words = (q.grep ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const kind = q.kind?.toLowerCase();
    let hit = entries.filter((e) => {
      if (q.n !== undefined && e.n !== q.n) return false;
      if (q.from !== undefined && e.n < q.from) return false;
      if (q.to !== undefined && e.n > q.to) return false;
      if (q.after !== undefined && e.n <= q.after) return false;
      const ms = Date.parse(e.at);
      if (ms < since || ms > until) return false;
      if (kind !== undefined && e.kind.toLowerCase() !== kind) return false;
      if (words.length) {
        const text = JSON.stringify(e.entry).toLowerCase();
        if (!words.every((w) => text.includes(w))) return false;
      }
      return true;
    });
    const selected = [q.n, q.from, q.to, q.after, q.since, q.until, q.kind, q.grep].some((x) => x !== undefined);
    const last = q.last ?? (selected ? undefined : 20);
    if (last !== undefined) hit = hit.slice(Math.max(0, hit.length - last));
    return hit;
  }

  /** The kinds a journal uses: count, the keys their entries use (most common first), the newest number. */
  kinds(name: string | undefined, scope: Scope = "live"): { kind: string; count: number; keys: string[]; last_n: number; name?: string }[] {
    const entries = this.journal(name, { last: Infinity }, scope);
    const by = new Map<string, { count: number; keys: Map<string, number>; last_n: number }>();
    for (const e of entries) {
      const k = e.kind;
      const b = by.get(k) ?? by.set(k, { count: 0, keys: new Map(), last_n: 0 }).get(k)!;
      b.count++;
      b.last_n = Math.max(b.last_n, e.n);
      for (const key of Object.keys(e.entry)) b.keys.set(key, (b.keys.get(key) ?? 0) + 1);
    }
    return [...by].map(([kind, b]) => ({ kind, count: b.count, keys: [...b.keys].sort((x, y) => y[1] - x[1]).map(([k]) => k), last_n: b.last_n }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  /** One atomic write: a state patch, a journal entry and ticket set changes, any of them. */
  record(rawName: string, req: RecordRequest): RecordResult {
    const name = wsName(rawName);
    checkRequest(req);
    const warnings: string[] = [];
    const add = [...new Set(req.tickets?.add ?? [])];
    const remove = [...new Set(req.tickets?.remove ?? [])];
    for (const id of add) this.t.mustGet(id);
    for (const id of remove) if (!/^\d{8}-[0-9a-f]{4,8}$/.test(id)) throw new TktError(`Invalid ticket id "${id}".`);
    if (req.entry) {
      for (const id of arr(req.entry.tickets)) if (typeof id === "string" && !this.t.get(id)) warnings.push(`entry.tickets: ticket ${id} is not in the live view`);
    }

    for (let attempt = 0; ; attempt++) {
      const s = guard(() => this.ledger.read(`s.${name}`));
      const j = guard(() => this.ledger.read(`j.${name}`));
      const items: BatchItem[] = [];
      const tries: string[] = [];
      let result: { state: Obj; conflicts: LeafConflict[] } | null = s ? foldState(s.events) : null;
      const shapeWarnings: string[] = [];

      const have = new Set(s?.sets.tickets ?? []);
      const adding = add.filter((id) => !have.has(id));
      const removing = remove.filter((id) => have.has(id));
      if (req.state !== undefined || adding.length || removing.length) {
        if (!s && req.state === undefined) throw new TktError(`No workstream ${name} yet: the first record needs "state" with a "title".`);
        let changed = adding.length + removing.length > 0;
        if (req.state !== undefined) {
          const before = s ? foldState(s.events) : null;
          const after = foldState([...(s?.events ?? []), draftEvent(name, s?.events ?? [], req.state)]);
          checkState(after.state);
          const size = bytes(after.state);
          if (size > LIMITS.stateMax) throw new TktError(`The state of ${name} would be ${kb(size)}; the limit is ${kb(LIMITS.stateMax)}. Keep it a summary: put details in a repository document, or a journal entry, and link to it.`);
          if (size > LIMITS.stateWarn) warnings.push(`the state of ${name} is ${kb(size)}: it is meant to be a summary a person reads in two minutes (aim for under ${kb(LIMITS.stateWarn)})`);
          const shape = this.shapeFor(after.state, req.state.shape !== undefined);
          if (shape && shape.check !== "guide") shapeWarnings.push(...checkSchema(shape.state, after.state, "").map((p) => `shape ${shape.name}: ${p}`));
          if (!before || JSON.stringify([before.state, before.conflicts]) !== JSON.stringify([after.state, after.conflicts])) changed = true;
          result = after;
          if (shape?.check === "enforce" && shapeWarnings.length) tries.push(...shapeWarnings);
        }
        if (!changed && req.if_rev !== undefined && s && s.rev !== req.if_rev) {
          throw new TktError(`Conflict: s.${name} is at rev ${s.rev}, you expected rev ${req.if_rev}.`, EXIT.CONFLICT);
        }
        if (changed) {
          const draft: EventDraft = { op: s ? "update" : "create", body: req.state !== undefined && Object.keys(req.state).length ? pretty(req.state) : "" };
          if (adding.length) draft.add = { tickets: adding };
          if (removing.length) draft.remove = { tickets: removing };
          const cond = s ? (req.if_rev !== undefined ? { ifRev: req.if_rev } : {}) : { create: true };
          items.push({ stream: `s.${name}`, draft, cond });
        }
      } else if (req.if_rev !== undefined && s && s.rev !== req.if_rev) {
        throw new TktError(`Conflict: s.${name} is at rev ${s.rev}, you expected rev ${req.if_rev}.`, EXIT.CONFLICT);
      }

      let n: number | null = null;
      if (req.entry !== undefined) {
        const entry = req.entry;
        const size = bytes(entry);
        if (size > LIMITS.entryMax) throw new TktError(`The entry is ${kb(size)}; the limit is ${kb(LIMITS.entryMax)}. Put the detail in a repository document and link to it.`);
        if (size > LIMITS.entryWarn) warnings.push(`the entry is ${kb(size)}: keep entries short (under ${kb(LIMITS.entryWarn)}) and link to details`);
        const shape = this.shapeFor(result?.state ?? {}, req.state?.shape !== undefined);
        const kind = str(entry.kind);
        const schema = shape?.kinds?.[kind];
        if (shape && shape.check !== "guide" && schema !== undefined) {
          const ps = checkSchema(schema, entry, "entry").map((p) => `shape ${shape.name}, kind ${kind}: ${p}`);
          shapeWarnings.push(...ps);
          if (shape.check === "enforce") tries.push(...ps);
        }
        const entries = j ? entriesOf(name, j.events) : [];
        n = entries.reduce((m, e) => Math.max(m, e.n), 0) + 1;
        items.push({ stream: `j.${name}`, draft: { op: "entry", extra: { n: String(n) }, body: pretty(entry) }, cond: j ? { ifRev: j.rev } : { create: true } });
      }

      if (tries.length) throw new TktError(`Nothing was written: the shape's check is enforce, and the write breaks it:\n${tries.map((p) => `  ${p}`).join("\n")}`);
      warnings.push(...shapeWarnings);

      try {
        const as = this.t.writer !== this.t.actor ? { actor: this.t.writer, at: Date.now() } : null;
        const done = items.length ? guard(() => (as ? this.ledger.batchAs(items, as) : this.ledger.batch(items))) : [];
        const st = done.find((a) => a.stream === `s.${name}`);
        const view = this.get(name)!;
        return {
          name, written: done.length > 0, rev: st?.rev ?? view?.rev ?? null, n, state_bytes: view?.state_bytes ?? 0,
          progress: view?.progress ?? progressOf([]), conflicts: (view?.conflicts ?? []).map((c) => c.path),
          shape: view?.shape?.name ?? null, warnings,
        };
      } catch (e) {
        if (!(e instanceof TktError && e.code === EXIT.CONFLICT) || attempt >= 9) throw e;
        if (req.if_rev !== undefined) {
          const now = guard(() => this.ledger.read(`s.${name}`));
          if (now && now.rev !== req.if_rev) throw e; // the state really changed since it was read
        }
        // Another session appended to the journal (or created the workstream) meanwhile: number again and retry.
      }
    }
  }

  // ── Shapes ──────────────────────────────────────────────────────────────

  shapes(): ShapeInfo[] {
    const names = new Set(Object.keys(BUILT_IN_SHAPES));
    try { for (const f of readdirSync(this.shapesDir())) if (f.endsWith(".json")) names.add(f.slice(0, -5)); } catch {}
    const out: ShapeInfo[] = [];
    for (const n of [...names].sort()) {
      try {
        const s = this.shape(n);
        out.push({ name: s.name, source: s.source, check: s.check, description: s.description, kinds: Object.keys(s.kinds ?? {}) });
      } catch (e: any) {
        warn(e.message);
      }
    }
    return out;
  }

  shape(name: string): Shape {
    const n = (name ?? "").trim().toLowerCase();
    if (!WS_RE.test(n)) throw new TktError(`Invalid shape name "${name}".`);
    const file = join(this.shapesDir(), `${n}.json`);
    let text: string | undefined;
    let source: Shape["source"] = "project";
    if (existsSync(file)) text = readFileSync(file, "utf8");
    else if (BUILT_IN_SHAPES[n]) { text = BUILT_IN_SHAPES[n]; source = "built-in"; }
    if (text === undefined) {
      const known = this.shapeNames();
      throw new TktError(`No shape ${n}.${known.length ? ` Shapes: ${known.join(", ")}.` : ""}`);
    }
    let raw: any;
    try { raw = JSON.parse(text); } catch (e: any) { throw new TktError(`.tickets/shapes/${n}.json is not valid JSON: ${e.message}`); }
    const where = source === "project" ? `.tickets/shapes/${n}.json` : `the built-in shape ${n}`;
    if (!isObj(raw)) throw new TktError(`${where}: expected a JSON object.`);
    const check = (raw.check ?? "warn") as Check;
    if (!["guide", "warn", "enforce"].includes(check)) throw new TktError(`${where}: "check" must be guide, warn or enforce, not ${JSON.stringify(raw.check)}.`);
    if (raw.state !== undefined && !isObj(raw.state) && typeof raw.state !== "boolean") throw new TktError(`${where}: "state" must be a JSON Schema object.`);
    if (raw.kinds !== undefined && !isObj(raw.kinds)) throw new TktError(`${where}: "kinds" must map each kind to a JSON Schema object.`);
    const display = raw.display !== undefined ? displayOf(raw.display, where) : undefined;
    const r = raw as Record<string, any>;
    return {
      name: n, source, description: typeof r.description === "string" ? r.description : "", check,
      ...(r.state !== undefined ? { state: r.state as Schema } : {}), ...(r.kinds !== undefined ? { kinds: r.kinds as Record<string, Schema> } : {}),
      ...(isObj(r.example) ? { example: r.example as Obj } : {}), ...(isObj(r.entry_examples) ? { entry_examples: r.entry_examples as Record<string, Obj> } : {}),
      ...(display ? { display } : {}),
      file: r as Obj,
    };
  }

  private shapeNames(): string[] {
    const names = new Set(Object.keys(BUILT_IN_SHAPES));
    try { for (const f of readdirSync(this.shapesDir())) if (f.endsWith(".json")) names.add(f.slice(0, -5)); } catch {}
    return [...names].sort();
  }

  private shapesDir(): string {
    return join(this.t.dir, "shapes");
  }

  /** The shape a state follows: its "shape" key, else the project's default.json, else none. Strict: an unknown name is an error. */
  private shapeFor(state: Obj, strict = false): Shape | null {
    const named = str(state.shape);
    if (named) {
      try { return this.shape(named); } catch (e) { if (strict) throw e; return null; }
    }
    if (existsSync(join(this.shapesDir(), "default.json"))) {
      try { return this.shape("default"); } catch (e) { if (strict) throw e; return null; }
    }
    return null;
  }

  // ── Tickets ─────────────────────────────────────────────────────────────

  private ticketMap(scope: Scope): Map<string, ListItem> {
    return new Map(this.t.list(scope).map((i) => [i.id, i]));
  }

  private ticketOf(id: string, items: Map<string, ListItem>): WsTicket {
    const i = items.get(id);
    const f = i?.fields ?? {};
    return {
      id, title: f.title ?? "", status: f.status ?? "", severity: f.severity ?? "", priority: f.priority ?? "", assignee: f.assignee ?? "",
      done: i ? this.t.wf.done.includes(f.status ?? "") : false, found: !!i,
    };
  }
}

// ── The state fold ─────────────────────────────────────────────────────────

type Op = { kind: "set" | "obj" | "del"; path: string[]; value?: Json; ev: number };

interface Folded {
  state: Obj;
  conflicts: LeafConflict[];
  sections: Record<string, Who>;
  created: { at: string; by: string };
  updated: { at: string; by: string };
  warnings: string[];
}

/** Events of a state stream, in fold order (topological), to the state. Pure and deterministic. */
export function foldState(events: LedgerEvent[]): Folded {
  const warnings: string[] = [];
  const index = new Map(events.map((e, i) => [e.id, i]));
  // Ancestors of every event (events are in topological order).
  const anc: Set<number>[] = events.map(() => new Set<number>());
  events.forEach((e, i) => {
    for (const p of e.parents) {
      const pi = index.get(p);
      if (pi === undefined) continue;
      anc[i]!.add(pi);
      for (const a of anc[pi]!) anc[i]!.add(a);
    }
  });
  const ops: Op[] = [];
  events.forEach((e, i) => {
    const { patch, error } = patchOf(e);
    if (error) warnings.push(`event ${e.id}: ${error}`);
    if (patch) opsOf(patch, [], i, ops);
  });
  const key = (p: string[]) => p.join("\u0000");
  const below = (p: string[], q: string[]) => q.length >= p.length && p.every((k, i) => q[i] === k);

  // Supersession: a later op that descends from an earlier one replaces it.
  const alive = ops.map(() => true);
  const byEvent = new Map<number, number[]>();
  ops.forEach((o, i) => (byEvent.get(o.ev) ?? byEvent.set(o.ev, []).get(o.ev)!).push(i));
  ops.forEach((a) => {
    for (const ev of anc[a.ev]!) {
      for (const bi of byEvent.get(ev) ?? []) {
        if (!alive[bi]) continue;
        const b = ops[bi]!;
        if (a.kind === "obj" ? key(a.path) === key(b.path) && b.kind !== "obj" : below(a.path, b.path)) alive[bi] = false;
      }
    }
  });
  const live = ops.filter((_, i) => alive[i]);

  // Build: the survivors in fold order; deletes only ever superseded something.
  // Keys keep the order in which they first appeared.
  const order = new Map<string, string[]>();
  for (const o of ops) {
    for (let i = 0; i < o.path.length; i++) {
      const pk = key(o.path.slice(0, i));
      const ks = order.get(pk) ?? order.set(pk, []).get(pk)!;
      if (!ks.includes(o.path[i]!)) ks.push(o.path[i]!);
    }
  }
  const reorder = (node: Obj, p: string[]): Obj => {
    const out: Obj = {};
    for (const k of [...(order.get(key(p)) ?? []), ...Object.keys(node)]) {
      if (!(k in node) || k in out) continue;
      const v = node[k]!;
      out[k] = isObj(v) ? reorder(v, [...p, k]) : v;
    }
    return out;
  };
  const built: Obj = {};
  for (const o of live) {
    if (o.kind === "del") continue;
    let node: Obj = built;
    for (const k of o.path.slice(0, -1)) {
      if (!isObj(node[k] as Json)) node[k] = {};
      node = node[k] as Obj;
    }
    const last = o.path.at(-1)!;
    if (o.kind === "set") node[last] = structuredClone(o.value!);
    else if (!isObj(node[last] as Json)) node[last] = {};
  }
  const state = reorder(built, []);

  // Conflicts: several different outcomes at one path, or a value next to a concurrent object below it.
  // A delete never conflicts: a concurrent write it did not see wins (as a concurrent label add does).
  const who = (o: Op) => ({ by: events[o.ev]!.actor, at: isoFromTs(events[o.ev]!.ts), event: events[o.ev]!.id });
  const outcome = (o: Op) => (o.kind === "set" ? JSON.stringify(o.value) : o.kind === "obj" ? "(object)" : "(deleted)");
  const atPath = new Map<string, Op[]>();
  for (const o of live) (atPath.get(key(o.path)) ?? atPath.set(key(o.path), []).get(key(o.path))!).push(o);
  const conflicts: LeafConflict[] = [];
  for (const group of atPath.values()) {
    const p = group[0]!.path;
    const distinct = new Map<string, Op>();
    for (const o of group) if (o.kind !== "del") distinct.set(outcome(o), o); // the latest op per outcome
    if (group.some((o) => o.kind === "set") && live.some((o) => o.path.length > p.length && below(p, o.path))) {
      const child = live.filter((o) => o.path.length > p.length && below(p, o.path)).at(-1)!;
      if (!distinct.has("(object)")) distinct.set("(object)", { ...child, kind: "obj", path: p });
    }
    if (distinct.size < 2) continue;
    const sorted = [...distinct.values()].sort((a, b) => b.ev - a.ev);
    conflicts.push({
      path: showPath(p),
      values: sorted.map((o) => ({ value: o.kind === "set" ? o.value! : o.kind === "obj" ? "(object)" : "(deleted)", ...who(o) })),
    });
  }
  conflicts.sort((a, b) => a.path.localeCompare(b.path));

  const sections: Record<string, Who> = {};
  for (const o of live) {
    const k = o.path[0]!;
    if (!(k in state)) continue;
    const w = who(o);
    if (!sections[k] || sections[k]!.at <= w.at) sections[k] = { at: w.at, by: w.by, event: w.event };
  }
  const ordered: Record<string, Who> = {};
  for (const k of Object.keys(state)) if (sections[k]) ordered[k] = sections[k]!;
  const first = events[0], lastEv = events.at(-1);
  const sorted = [...events].sort((a, b) => (a.ts < b.ts ? -1 : 1));
  return {
    state, conflicts, sections: ordered, warnings,
    created: { at: first ? isoFromTs(sorted[0]!.ts) : "", by: first ? sorted[0]!.actor : "" },
    updated: { at: lastEv ? isoFromTs(sorted.at(-1)!.ts) : "", by: lastEv ? sorted.at(-1)!.actor : "" },
  };
}

function opsOf(patch: Obj, prefix: string[], ev: number, out: Op[]): void {
  for (const [k, v] of Object.entries(patch)) {
    const path = [...prefix, k];
    if (v === null) out.push({ kind: "del", path, ev });
    else if (isObj(v)) { out.push({ kind: "obj", path, ev }); opsOf(v, path, ev, out); }
    else out.push({ kind: "set", path, value: v, ev });
  }
}

/** An event's body as a patch (an empty body is a ticket-only change). */
function patchOf(e: LedgerEvent): { patch: Obj | null; error?: string } {
  if (!e.body.trim()) return { patch: null };
  try {
    const v = JSON.parse(e.body);
    return isObj(v) ? { patch: v } : { patch: null, error: "the body is not a JSON object" };
  } catch (err: any) {
    return { patch: null, error: `the body is not valid JSON (${err.message})` };
  }
}

/** A stand-in for the event a write would add: it descends from everything in the live view. */
function draftEvent(name: string, events: LedgerEvent[], patch: Obj): LedgerEvent {
  return {
    id: "99991231T235959.999Z-draft-ffffffff", stream: `s.${name}`, ts: "99991231T235959.999Z", actor: "draft", op: "update",
    parents: events.map((e) => e.id), set: {}, add: {}, remove: {}, body: JSON.stringify(patch),
  };
}

function entriesOf(name: string, events: LedgerEvent[]): Entry[] {
  const out: Entry[] = [];
  for (const e of events) {
    if (e.op !== "entry") continue;
    let entry: Obj;
    try {
      const v = JSON.parse(e.body);
      if (!isObj(v)) continue;
      entry = v;
    } catch {
      continue;
    }
    const n = Number((e.extra as any)?.n);
    out.push({
      name, n: Number.isInteger(n) && n > 0 ? n : 0, at: isoFromTs(e.ts), actor: e.actor, kind: str(entry.kind), title: str(entry.title),
      entry, event: e.id, tickets: arr(entry.tickets).filter((x): x is string => typeof x === "string"),
    });
  }
  return out.sort((a, b) => a.n - b.n || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

function headline(e: Entry): Headline {
  return { name: e.name, n: e.n, at: e.at, actor: e.actor, kind: e.kind, title: e.title };
}

function progressOf(tickets: WsTicket[]): Progress {
  const by_status: Record<string, number> = {};
  for (const x of tickets) by_status[x.status || "(unknown)"] = (by_status[x.status || "(unknown)"] ?? 0) + 1;
  const done = tickets.filter((x) => x.done).length;
  return { total: tickets.length, done, not_done: tickets.length - done, by_status };
}

// ── Checks ─────────────────────────────────────────────────────────────────

function checkRequest(req: RecordRequest): void {
  if (!isObj(req as any)) throw new TktError("A record is a JSON object: {\"state\": {...}, \"entry\": {...}, \"tickets\": {\"add\": [...]}}.");
  const unknown = Object.keys(req).filter((k) => !RECORD_KEYS.includes(k));
  if (unknown.length) throw new TktError(`Unknown key${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => `"${k}"`).join(", ")} in the record. Allowed: ${RECORD_KEYS.join(", ")}.`);
  if (req.state !== undefined && !isObj(req.state as Json)) throw new TktError('"state" must be a JSON object: a merge patch (send only what changed; null deletes).');
  if (req.entry !== undefined) {
    if (!isObj(req.entry as Json)) throw new TktError('"entry" must be a JSON object with a "title".');
    if (typeof req.entry.title !== "string" || !req.entry.title.trim()) throw new TktError('A journal entry needs a "title": one line saying what happened.');
    if (req.entry.kind !== undefined && (typeof req.entry.kind !== "string" || !KIND_RE.test(req.entry.kind))) throw new TktError('"kind" must be a short label: letters, digits, ".", "_" and "-".');
    if (req.entry.tickets !== undefined && (!Array.isArray(req.entry.tickets) || req.entry.tickets.some((x) => typeof x !== "string"))) throw new TktError('"tickets" in an entry must be a list of ticket ids.');
  }
  if (req.tickets !== undefined) {
    if (!isObj(req.tickets as any)) throw new TktError('"tickets" must be {"add": [...], "remove": [...]}.');
    for (const k of Object.keys(req.tickets)) if (k !== "add" && k !== "remove") throw new TktError(`Unknown key "tickets.${k}": use "add" and "remove".`);
    for (const k of ["add", "remove"] as const) {
      const v = req.tickets[k];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) throw new TktError(`"tickets.${k}" must be a list of ticket ids.`);
    }
  }
  if (req.if_rev !== undefined && (!Number.isInteger(req.if_rev) || req.if_rev < 0)) throw new TktError('"if_rev" must be a whole number: the rev you read.');
  if (req.state === undefined && req.entry === undefined && req.tickets === undefined) throw new TktError('Nothing to record: give "state", "entry" or "tickets".');
}

function checkState(state: Obj): void {
  if (typeof state.title !== "string" || !state.title.trim()) throw new TktError('A workstream\'s state needs a "title": one line naming the story. It cannot be deleted.');
  for (const k of ["status", "summary", "shape"]) {
    if (state[k] !== undefined && typeof state[k] !== "string") throw new TktError(`"${k}" must be a string.`);
  }
  if (typeof state.status === "string" && /\s/.test(state.status.trim())) throw new TktError(`"status" is one short word, such as active, design, testing, blocked, paused or done; got "${state.status}".`);
}

/** A subset of JSON Schema: type, enum, const, required, properties, additionalProperties, items, pattern, lengths, sizes, bounds, if/then/else. */
export function checkSchema(schema: Schema | undefined, value: unknown, path: string, out: string[] = []): string[] {
  if (schema === undefined || schema === true) return out;
  const at = path || "(state)";
  if (schema === false) { out.push(`${at}: not allowed`); return out; }
  const s = schema as Record<string, any>;
  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((ty) => typeIs(ty, value))) { out.push(`${at}: must be ${types.join(" or ")}, not ${typeName(value)}`); return out; }
  }
  if (Array.isArray(s.enum) && !s.enum.some((x: unknown) => JSON.stringify(x) === JSON.stringify(value))) {
    out.push(`${at}: must be one of ${s.enum.map((x: unknown) => JSON.stringify(x)).join(", ")}, not ${JSON.stringify(value)}`);
  }
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(value)) out.push(`${at}: must be ${JSON.stringify(s.const)}`);
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) out.push(`${at}: at least ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && value.length > s.maxLength) out.push(`${at}: at most ${s.maxLength} characters (it has ${value.length})`);
    if (typeof s.pattern === "string") { try { if (!new RegExp(s.pattern, "u").test(value)) out.push(`${at}: must match ${s.pattern}`); } catch {} }
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push(`${at}: at least ${s.minimum}`);
    if (typeof s.maximum === "number" && value > s.maximum) out.push(`${at}: at most ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) out.push(`${at}: at least ${s.minItems} items`);
    if (typeof s.maxItems === "number" && value.length > s.maxItems) out.push(`${at}: at most ${s.maxItems} items (it has ${value.length})`);
    if (s.items !== undefined) value.forEach((x, i) => checkSchema(s.items, x, `${path}[${i}]`, out));
  }
  if (isObj(value as Json)) {
    const o = value as Obj;
    const child = (k: string) => (path ? `${path}.${showKey(k)}` : showKey(k));
    for (const k of Array.isArray(s.required) ? s.required : []) if (!(k in o)) out.push(`${child(k)}: is missing`);
    const props: Record<string, Schema> = isObj(s.properties) ? (s.properties as Record<string, Schema>) : {};
    for (const [k, v] of Object.entries(o)) {
      if (k in props) checkSchema(props[k], v, child(k), out);
      else if (s.additionalProperties !== undefined) {
        if (s.additionalProperties === false) out.push(`${child(k)}: not allowed (the shape lists ${Object.keys(props).join(", ") || "no keys"})`);
        else checkSchema(s.additionalProperties, v, child(k), out);
      }
    }
  }
  if (s.if !== undefined && (s.then !== undefined || s.else !== undefined)) {
    const ok = checkSchema(s.if, value, path).length === 0;
    if (ok && s.then !== undefined) checkSchema(s.then, value, path, out);
    if (!ok && s.else !== undefined) checkSchema(s.else, value, path, out);
  }
  return out;
}

function typeIs(ty: string, v: unknown): boolean {
  switch (ty) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return isObj(v as Json);
    case "null": return v === null;
    default: return true;
  }
}

function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "an array" : isObj(v as Json) ? "an object" : typeof v === "string" ? "a string" : typeof v === "number" ? "a number" : typeof v;
}

// ── Helpers ────────────────────────────────────────────────────────────────

export function isObj(v: Json | undefined): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: Json | undefined): string {
  return typeof v === "string" ? v : "";
}

function arr(v: Json | undefined): Json[] {
  return Array.isArray(v) ? v : [];
}

function bytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v));
}

function kb(n: number): string {
  return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
}

export function pretty(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

function showKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k);
}

export function showPath(p: string[]): string {
  return p.map(showKey).join(".");
}

/** The value at a dotted path ("phases.p3"), or undefined. Keys with dots can be quoted: tests."a.b". */
export function valueAt(state: Obj, path: string): Json | undefined {
  const keys = splitPath(path);
  let v: Json | undefined = state;
  for (const k of keys) {
    if (!isObj(v)) return undefined;
    v = v[k];
  }
  return v;
}

function splitPath(path: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^.]+)/g;
  for (let m; (m = re.exec(path));) out.push(m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2]!);
  return out;
}

/** A local date (YYYY-MM-DD: the start of that day, or its end for until) or an ISO time, in ms. */
function timeOf(s: string, what: string, end: boolean): number {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (d) {
    const t = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
    if (end) t.setDate(t.getDate() + 1);
    return t.getTime() - (end ? 1 : 0);
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new TktError(`--${what} expects a date (YYYY-MM-DD) or a time (2026-12-28T14:00), got "${s}".`);
  return ms;
}

/** Ticket ids mentioned anywhere in a value. */
export function ticketIdsIn(v: unknown): string[] {
  return [...new Set(JSON.stringify(v ?? null).match(TICKET_ID_RE) ?? [])];
}

export { EVENT_ID_RE };
