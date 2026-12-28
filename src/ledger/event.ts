import yaml from "js-yaml";
import { randomBytes } from "crypto";

// ── Event file format ─────────────────────────────────────────────────────
//
//   <root>/<shard>/<stream>/<id>.md          id = <ts>-<actor-slug>-<rand8>
//
//   ---
//   op: update
//   actor: agent2
//   parents: [20261208T061002.017Z-agent1-03bd5c2e]
//   set:
//     status: in-progress
//   add:
//     labels: [ui]
//   remove:
//     labels: [mobile]
//   body_is: description          (optional: the body is the new value of this field)
//   ---
//
//   <body: free text — a comment, a description, a message>
//
// Files are written once and never modified. The file name carries the
// timestamp, so `ls` of a stream directory lists its history in order.

export interface EventDraft {
  op: string;
  /** Register writes: field → new value ("" clears). */
  set?: Record<string, string>;
  /** Set-field element additions / removals. */
  add?: Record<string, string[]>;
  remove?: Record<string, string[]>;
  /** If given, the body is also the new value of this register field. */
  bodyIs?: string;
  body?: string;
  /** More frontmatter keys, written as plain strings (a layer's own data, e.g. a journal entry's number). */
  extra?: Record<string, string>;
}

export interface LedgerEvent {
  id: string;
  stream: string;
  /** Compact UTC timestamp from the id, e.g. 20261208T061455.880Z. Sortable. */
  ts: string;
  actor: string;
  op: string;
  parents: string[];
  set: Record<string, string>;
  add: Record<string, string[]>;
  remove: Record<string, string[]>;
  bodyIs?: string;
  body: string;
  extra?: Record<string, unknown>;
}

export const STREAM_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const EVENT_ID_RE = /^(\d{8}T\d{6}\.\d{3}Z)-([a-z0-9._-]{1,32})-([0-9a-f]{8})$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const TS_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.(\d{3})Z$/;

// ── Timestamps and ids ────────────────────────────────────────────────────

export function tsFromMs(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "");
}

export function msFromTs(ts: string): number {
  const m = TS_RE.exec(ts);
  if (!m) throw new Error(`bad timestamp ${ts}`);
  const [, y, mo, d, h, mi, s, ms] = m.map(Number) as number[];
  return Date.UTC(y!, mo! - 1, d!, h!, mi!, s!, ms!);
}

export function isoFromTs(ts: string): string {
  return new Date(msFromTs(ts)).toISOString();
}

export function actorSlug(actor: string): string {
  return actor.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 32) || "anon";
}

export function newEventId(ts: string, actor: string): string {
  return `${ts}-${actorSlug(actor)}-${randomBytes(4).toString("hex")}`;
}

/** Globally unique stream id: YYYYMMDD-<8 hex> (32 random bits per day). */
export function newStreamId(ms = Date.now()): string {
  return `${tsFromMs(ms).slice(0, 8)}-${randomBytes(4).toString("hex")}`;
}

/** One hex digit, stable for a stream id — keeps directories small. */
export function shardOf(stream: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < stream.length; i++) h = Math.imul(h ^ stream.charCodeAt(i), 0x01000193);
  return ((h >>> 0) & 0xf).toString(16);
}

// ── Validation ────────────────────────────────────────────────────────────

export function validateDraft(d: EventDraft): void {
  if (typeof d.op !== "string" || !d.op.trim()) throw new Error("event op is required");
  for (const k of Object.keys(d.set ?? {})) if (!KEY_RE.test(k)) throw new Error(`invalid field name "${k}"`);
  for (const sec of [d.add, d.remove]) {
    for (const [k, v] of Object.entries(sec ?? {})) {
      if (!KEY_RE.test(k)) throw new Error(`invalid field name "${k}"`);
      if (!Array.isArray(v)) throw new Error(`${k}: expected a list`);
    }
  }
  for (const [k, items] of Object.entries(d.add ?? {})) {
    const rm = new Set(d.remove?.[k] ?? []);
    for (const x of items) if (rm.has(x)) throw new Error(`${k}: "${x}" is both added and removed`);
  }
  if (d.bodyIs !== undefined) {
    if (!KEY_RE.test(d.bodyIs)) throw new Error(`invalid body_is field "${d.bodyIs}"`);
    if (d.set && d.bodyIs in d.set) throw new Error(`${d.bodyIs} is set twice (set and body_is)`);
  }
  for (const [k, v] of Object.entries(d.extra ?? {})) {
    if (!KEY_RE.test(k) || KNOWN.has(k)) throw new Error(`invalid extra frontmatter key "${k}"`);
    if (typeof v !== "string") throw new Error(`${k}: expected a string`);
  }
}

// ── Serialize ─────────────────────────────────────────────────────────────

export function serializeEvent(e: LedgerEvent): string {
  const lines = [
    "---",
    `op: ${scalar(e.op)}`,
    `actor: ${scalar(e.actor)}`,
    `parents: [${e.parents.join(", ")}]`,
  ];
  const section = <T>(name: string, m: Record<string, T>, fmt: (v: T) => string) => {
    const keys = Object.keys(m);
    if (!keys.length) return;
    lines.push(`${name}:`);
    for (const k of keys) lines.push(`  ${k}: ${fmt(m[k]!)}`);
  };
  section("set", e.set, (v) => scalar(v));
  section("add", e.add, list);
  section("remove", e.remove, list);
  if (e.bodyIs) lines.push(`body_is: ${e.bodyIs}`);
  for (const [k, v] of Object.entries(e.extra ?? {})) if (typeof v === "string" && !KNOWN.has(k)) lines.push(`${k}: ${scalar(v)}`);
  lines.push("---");
  const body = normText(e.body);
  return lines.join("\n") + "\n" + (body ? `\n${body}\n` : "");
}

function list(items: string[]): string {
  return `[${items.map((s) => (needsQuote(s) || /[,\[\]{}]/.test(s) ? quote(s) : s)).join(", ")}]`;
}

/** YAML scalar: plain when unambiguous, JSON-quoted (valid YAML) otherwise. */
export function scalar(s: string): string {
  if (s === "") return '""';
  return needsQuote(s) ? quote(s) : s;
}

function quote(s: string): string {
  return JSON.stringify(s).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function needsQuote(s: string): boolean {
  return (
    /[:#\[\]{}&*!|>'"%@`,]/.test(s) ||
    /[\x00-\x1f\x7f\u2028\u2029\ufeff]/.test(s) ||
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s) || // lone surrogates
    /^\s|\s$/.test(s) ||
    /^[-?]/.test(s) ||
    /^(?:true|false|yes|no|on|off|y|n|null|~)$/i.test(s) ||
    /^[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(s) ||
    /^(?:0x[0-9a-f]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i.test(s) ||
    /^\d{4}-\d\d?-\d\d?(?:[Tt\s]|$)/.test(s)
  );
}

/** Bodies are stored without leading blank lines or trailing whitespace. */
export function normText(s: string | undefined): string {
  return (s ?? "").replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

// ── Parse ─────────────────────────────────────────────────────────────────

const KNOWN = new Set(["op", "actor", "parents", "set", "add", "remove", "body_is"]);

export function parseEvent(text: string, stream: string, id: string): LedgerEvent {
  const idm = EVENT_ID_RE.exec(id);
  if (!idm) throw new Error(`not an event file name: ${id}.md`);
  const raw = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const m = raw.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!m) throw new Error("missing frontmatter");
  const fm = yaml.load(m[1]!, { schema: yaml.FAILSAFE_SCHEMA }) as Record<string, unknown> | null;
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) throw new Error("frontmatter is not a mapping");

  const str = (k: string) => {
    const v = fm[k];
    if (v === undefined || v === null) return "";
    if (typeof v !== "string") throw new Error(`${k}: expected a string`);
    return v;
  };
  const op = str("op");
  if (!op) throw new Error("op is missing");
  const parents = fm.parents ?? [];
  if (!Array.isArray(parents) || parents.some((p) => typeof p !== "string" || !EVENT_ID_RE.test(p))) {
    throw new Error("parents: expected a list of event ids");
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fm)) if (!KNOWN.has(k)) extra[k] = v;

  const e: LedgerEvent = {
    id, stream, ts: idm[1]!,
    actor: str("actor"),
    op,
    parents: parents as string[],
    set: strMap(fm.set, "set"),
    add: listMap(fm.add, "add"),
    remove: listMap(fm.remove, "remove"),
    body: normText(m[2]),
  };
  const bodyIs = str("body_is");
  if (bodyIs) e.bodyIs = bodyIs;
  if (Object.keys(extra).length) e.extra = extra;
  return e;
}

function strMap(v: unknown, what: string): Record<string, string> {
  if (v === undefined || v === null || v === "") return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${what}: expected a mapping`);
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === null) { out[k] = ""; continue; }
    if (typeof x !== "string") throw new Error(`${what}.${k}: expected a string`);
    out[k] = x;
  }
  return out;
}

function listMap(v: unknown, what: string): Record<string, string[]> {
  if (v === undefined || v === null || v === "") return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${what}: expected a mapping`);
  const out: Record<string, string[]> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!Array.isArray(x) || x.some((i) => typeof i !== "string")) throw new Error(`${what}.${k}: expected a list`);
    out[k] = x as string[];
  }
  return out;
}
