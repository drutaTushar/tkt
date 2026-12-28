import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { print, readStdin } from "../out";
import { Tickets } from "../tickets";
import {
  TICKET_ID_RE, Workstreams, isObj, pretty, valueAt, wsName,
  type Entry, type JournalQuery, type RecordRequest, type RecordResult, type WsSummary, type WsView,
} from "../ws";

// tkt ws, tkt journal, tkt record (docs/workstreams-design.md §7, §8).

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/**
 * tkt ws [--all]                         every workstream
 * tkt ws NAME [--section PATH] [--log [--since T]]
 * tkt ws --shapes | --shape NAME
 */
export function cmdWs(args: string[]) {
  const flags = parseFlags(args, ["all", "section", "log", "since", "shapes", "shape", "branch", "json"]);
  if (flags.positional.length > 1) throw new TktError("Usage: tkt ws [NAME] [--section PATH] [--log [--since TIME]] [--all] [--branch] [--json]\n       tkt ws --shapes | --shape NAME");
  const scope = flags.has("branch") ? "branch" : "live";
  const t = Tickets.open();
  const w = new Workstreams(t);
  try {
    if (flags.has("shapes")) {
      const list = w.shapes();
      print(list, () => list.map((s) => `${s.name.padEnd(14)} ${s.source.padEnd(9)} ${s.check.padEnd(8)} ${s.description}${s.kinds.length ? `\n${" ".repeat(34)}entry kinds: ${s.kinds.join(", ")}` : ""}`).join("\n") +
        "\n\nA workstream follows a shape with \"shape\": \"NAME\" in its state. tkt ws --shape NAME shows one;\nyour own go in .tickets/shapes/NAME.json (default.json: for workstreams that name none).");
      return;
    }
    if (flags.has("shape")) {
      const s = w.shape(flags.get("shape")!);
      print(s.file, pretty(s.file));
      return;
    }
    const name = flags.positional[0];
    if (name === undefined) {
      if (flags.has("section") || flags.has("log")) throw new TktError("--section and --log need a workstream name: tkt ws NAME --log");
      const list = w.list(scope, flags.has("all"));
      const hidden = flags.has("all") ? 0 : w.list(scope, true).length - list.length;
      print(list, () => renderList(list, hidden));
      return;
    }
    if (flags.has("log")) {
      const log = w.log(name, scope, flags.get("since"));
      print(log, () => log.length ? log.map((c) => {
        const head = `${local(c.at)}  ${c.actor}  ${c.op}`;
        const body = c.patch ? indent(compact(c.patch), "  ") : "";
        const tk = [...c.add.map((x) => `+${x}`), ...c.remove.map((x) => `-${x}`)];
        return [head, body, tk.length ? `  tickets: ${tk.join(" ")}` : ""].filter(Boolean).join("\n");
      }).join("\n") : `No changes to the state of ${wsName(name)}${flags.get("since") ? ` since ${flags.get("since")}` : ""}.`);
      return;
    }
    const v = w.mustGet(name, scope);
    if (flags.has("section")) {
      const path = flags.get("section")!;
      const value = valueAt(v.state, path);
      if (value === undefined) throw new TktError(`${v.name} has no ${path}. Its sections: ${Object.keys(v.state).join(", ") || "none"}.`);
      const tmap = ticketStatus(v);
      print({ name: v.name, path, value }, () => (isObj(value) || Array.isArray(value) ? render(value as Json, "", tmap).join("\n") : annotate(String(value), tmap)));
      return;
    }
    print(v, () => renderView(v));
  } finally {
    w.close();
  }
}

/** tkt journal [NAME] [N | N..M] [--last K] [--after N] [--since D] [--until D] [--kind K] [--grep W] [--full] [--count] [--kinds] */
export function cmdJournal(args: string[]) {
  const flags = parseFlags(args, ["last", "after", "since", "until", "kind", "grep", "full", "count", "kinds", "branch", "json"]);
  if (flags.positional.length > 2) throw new TktError("Usage: tkt journal [NAME] [N | N..M] [--last K] [--after N] [--since DATE] [--until DATE] [--kind K] [--grep \"words\"] [--full] [--count] [--kinds]");
  const scope = flags.has("branch") ? "branch" : "live";
  const [name, sel] = flags.positional;
  const q: JournalQuery = {};
  if (sel !== undefined) {
    const m = /^(\d+)(?:\.\.(\d+))?$/.exec(sel);
    if (!m) throw new TktError(`Expected an entry number or a range (14 or 14..17), got "${sel}".`);
    if (m[2] === undefined) q.n = Number(m[1]);
    else { q.from = Number(m[1]); q.to = Number(m[2]); }
  }
  const int = (f: string) => {
    if (!flags.has(f)) return undefined;
    const n = Number(flags.get(f));
    if (!Number.isInteger(n) || n < 0) throw new TktError(`--${f} expects a whole number, got "${flags.get(f)}".`);
    return n;
  };
  const last = int("last"), after = int("after");
  if (last !== undefined) q.last = last;
  if (after !== undefined) q.after = after;
  for (const f of ["since", "until", "kind", "grep"] as const) if (flags.has(f)) q[f] = flags.get(f)!;
  const t = Tickets.open();
  const w = new Workstreams(t);
  try {
    if (flags.has("kinds")) {
      const kinds = w.kinds(name, scope);
      print(kinds, () => kinds.length
        ? kinds.map((k) => `${(k.kind || "(no kind)").padEnd(16)} ${String(k.count).padStart(4)}  last #${k.last_n}  keys: ${k.keys.join(", ")}`).join("\n")
        : "No journal entries yet.");
      return;
    }
    if (flags.has("count")) {
      const n = w.journal(name, { ...q, last: q.last ?? Infinity }, scope).length;
      print({ count: n }, `${n} ${n === 1 ? "entry" : "entries"}`);
      return;
    }
    const full = flags.has("full") || q.n !== undefined || q.from !== undefined;
    const entries = w.journal(name, q, scope);
    const shown = entries.map((e) => (full ? e : { name: e.name, n: e.n, at: e.at, actor: e.actor, kind: e.kind, title: e.title }));
    print(shown, () => {
      if (!entries.length) return name === undefined ? "No journal entries match." : `No entries in the journal of ${wsName(name)} match.`;
      return entries.map((e) => (full ? renderEntry(e, name === undefined) : headline(e, name === undefined))).join(full ? "\n\n" : "\n");
    });
  } finally {
    w.close();
  }
}

/**
 * tkt record NAME [JSON] [--stdin] [--add-ticket ID]... [--remove-ticket ID]... [--if-rev N]
 * One atomic write: {"state": <merge patch>, "entry": {...}, "tickets": {"add": [...], "remove": [...]}, "if_rev": N}.
 */
export async function cmdRecord(args: string[]) {
  const flags = parseFlags(args, ["stdin", "add-ticket", "remove-ticket", "if-rev", "json"]);
  const [name, inline] = flags.positional;
  if (name === undefined || flags.positional.length > 2) {
    throw new TktError(`Usage: tkt record NAME --stdin   with {"state": {...}, "entry": {...}, "tickets": {"add": [...]}} (any of them)
       tkt record NAME '{"entry": {"title": "..."}}'
       tkt record NAME --add-ticket ID [--remove-ticket ID]`);
  }
  let req: RecordRequest = {};
  const text = flags.has("stdin") ? await readStdin() : inline;
  if (text !== undefined) {
    try { req = JSON.parse(text); } catch (e: any) { throw new TktError(`The record is not valid JSON: ${e.message}`); }
    if (!isObj(req as any)) throw new TktError('The record must be a JSON object: {"state": {...}, "entry": {...}, "tickets": {...}}.');
  }
  const add = flags.all("add-ticket").flatMap(split), remove = flags.all("remove-ticket").flatMap(split);
  if (add.length || remove.length) {
    const tk = isObj(req.tickets as any) ? req.tickets! : {};
    req.tickets = { ...tk, ...(add.length ? { add: [...(tk.add ?? []), ...add] } : {}), ...(remove.length ? { remove: [...(tk.remove ?? []), ...remove] } : {}) };
  }
  if (flags.has("if-rev")) {
    const n = Number(flags.get("if-rev"));
    if (!Number.isInteger(n) || n < 0) throw new TktError(`--if-rev expects a whole number, got "${flags.get("if-rev")}".`);
    req.if_rev = n;
  }
  const t = Tickets.open();
  const w = new Workstreams(t);
  try {
    const r = w.record(name, req);
    print(r, () => recordText(r));
  } finally {
    w.close();
  }
}

export function recordText(r: RecordResult): string {
  const parts = [
    r.n !== null ? `entry #${r.n}` : "",
    r.rev !== null ? `state rev ${r.rev} (${(r.state_bytes / 1024).toFixed(1)} KB)` : "",
    r.progress.total ? `tickets ${r.progress.done} of ${r.progress.total} done` : "",
  ].filter(Boolean);
  return [
    `${r.written ? "Recorded" : "Nothing changed in"} ${r.name}${parts.length ? `: ${parts.join(", ")}` : ""}`,
    ...(r.conflicts.length ? [`conflicted: ${r.conflicts.join(", ")} (tkt ws ${r.name} shows the values; write one to resolve it)`] : []),
    ...r.warnings.map((x) => `warning: ${x}`),
  ].join("\n");
}

// ── Text ────────────────────────────────────────────────────────────────

const local = (iso: string) => {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function renderList(list: WsSummary[], hidden: number): string {
  const more = hidden ? `\n(${hidden} done or dropped: tkt ws --all)` : "";
  if (!list.length) return (hidden ? "No active workstreams." : 'No workstreams yet. Start one with: tkt record NAME --stdin   ({"state": {"title": "...", ...}})') + more;
  const pad = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w));
  const nameW = Math.min(24, Math.max(...list.map((w) => w.name.length)));
  return list.map((w) => [
    pad(w.name, nameW), pad(w.status || "—", 10),
    pad(w.progress.total ? `${w.progress.done}/${w.progress.total} tickets` : "", 13),
    pad(w.journal.count ? `${w.journal.count} ${w.journal.count === 1 ? "entry" : "entries"}` : "", 11),
    `${local(w.updated_at)} ${pad(w.updated_by, 14)}`,
    w.title || (w.rev === null ? "(journal only)" : ""),
  ].join("  ").trimEnd()).join("\n") + more;
}

function ticketStatus(v: WsView): Map<string, string> {
  return new Map(v.tickets.filter((x) => x.found).map((x) => [x.id, x.status]));
}

function renderView(v: WsView): string {
  const tmap = ticketStatus(v);
  const out: string[] = [];
  out.push(`${v.name}${v.title ? ` · ${v.title}` : ""}`);
  const meta = [v.status, v.rev !== null ? `rev ${v.rev}` : "journal only", v.shape ? `shape ${v.shape.name} (${v.shape.check})` : "", v.rev !== null ? `${(v.state_bytes / 1024).toFixed(1)} KB` : ""].filter(Boolean);
  out.push(meta.join(" · "));
  if (v.summary) out.push(annotate(v.summary, tmap));
  if (v.progress.total) {
    const open = v.tickets.filter((x) => !x.done);
    const shown = open.slice(0, 6).map((x) => x.found ? `${x.id} (${[x.severity, x.status].filter(Boolean).join(", ")}) ${x.title}` : `${x.id} (not in the live view)`);
    out.push(`Tickets: ${v.progress.done} of ${v.progress.total} done${open.length ? `; not done:\n${shown.map((s) => `  ${s}`).join("\n")}${open.length > 6 ? `\n  … and ${open.length - 6} more` : ""}` : ""}`);
  }
  const last = v.journal.last.at(-1);
  if (v.updated_at || v.journal.count) {
    out.push([v.updated_at ? `Updated ${local(v.updated_at)} by ${v.updated_by}` : "", `journal: ${v.journal.count} ${v.journal.count === 1 ? "entry" : "entries"}${last ? `, last #${last.n} "${last.title}"` : ""}`].filter(Boolean).join(" · "));
  }
  for (const c of v.conflicts) {
    out.push(`⚠ conflicted ${c.path}: ${c.values.map((x, i) => `${i ? "also " : ""}${typeof x.value === "string" ? x.value : JSON.stringify(x.value)} (${x.by}, ${local(x.at)})`).join("; ")}`);
  }
  for (const p of v.shape_problems) out.push(`⚠ shape ${v.shape?.name}: ${p}`);
  for (const w of v.warnings) out.push(`⚠ ${w}`);
  const body: Record<string, Json> = {};
  for (const [k, x] of Object.entries(v.state)) if (!["title", "status", "summary", "shape"].includes(k)) body[k] = x as Json;
  if (Object.keys(body).length) out.push("", ...render(body, "", tmap));
  if (v.journal.last.length) out.push("", "Journal (latest):", ...v.journal.last.map((e) => `  ${headline(e as Entry, false)}`));
  return out.join("\n");
}

/** A JSON value as compact indented text: objects as keys, arrays as "- " items, small flat objects on one line. */
function render(v: Json, ind: string, tmap: Map<string, string>): string[] {
  if (Array.isArray(v)) return v.flatMap((x) => item(x, ind, tmap));
  if (isObj(v as any)) return Object.entries(v as Record<string, Json>).flatMap(([k, x]) => field(k, x, ind, tmap));
  return [`${ind}${scalar(v, tmap)}`];
}

function field(k: string, x: Json, ind: string, tmap: Map<string, string>): string[] {
  if (Array.isArray(x)) {
    if (!x.length) return [`${ind}${k}: []`];
    const flat = x.every((y) => !isObj(y as any) && !Array.isArray(y));
    const line = x.map((y) => scalar(y, tmap)).join(", ");
    if (flat && x.every((y) => typeof y !== "string" || y.length <= 24) && line.length <= 80) return [`${ind}${k}: ${line}`];
    return [`${ind}${k}:`, ...x.flatMap((y) => item(y, ind + "  ", tmap))];
  }
  if (isObj(x as any)) {
    const o = x as Record<string, Json>;
    const inline = flatLine(o, tmap);
    if (inline !== null) return [`${ind}${k}: ${inline}`];
    return [`${ind}${k}:`, ...Object.entries(o).flatMap(([kk, y]) => field(kk, y, ind + "  ", tmap))];
  }
  const s = scalar(x, tmap);
  if (s.includes("\n")) return [`${ind}${k}: |`, ...s.split("\n").map((l) => `${ind}  ${l}`)];
  return [`${ind}${k}: ${s}`];
}

function item(x: Json, ind: string, tmap: Map<string, string>): string[] {
  if (isObj(x as any)) {
    const o = x as Record<string, Json>;
    const inline = flatLine(o, tmap);
    if (inline !== null) return [`${ind}- ${inline}`];
    const lines = Object.entries(o).flatMap(([k, y]) => field(k, y, ind + "  ", tmap));
    return lines.length ? [`${ind}- ${lines[0]!.trimStart()}`, ...lines.slice(1)] : [`${ind}- {}`];
  }
  if (Array.isArray(x)) return [`${ind}-`, ...x.flatMap((y) => item(y, ind + "  ", tmap))];
  return [`${ind}- ${scalar(x, tmap)}`];
}

/** A small object of scalars on one line: "name: Email login · status: done", or null. */
function flatLine(o: Record<string, Json>, tmap: Map<string, string>): string | null {
  const parts: string[] = [];
  for (const [k, y] of Object.entries(o)) {
    if (isObj(y as any)) return null;
    if (Array.isArray(y)) {
      if (y.some((z) => isObj(z as any) || Array.isArray(z))) return null;
      parts.push(`${k}: ${y.map((z) => scalar(z, tmap)).join(", ")}`);
    } else {
      const s = scalar(y, tmap);
      if (s.includes("\n")) return null;
      parts.push(`${k}: ${s}`);
    }
  }
  const line = parts.join(" · ");
  return line.length <= 110 ? line : null;
}

function scalar(v: Json, tmap: Map<string, string>): string {
  return typeof v === "string" ? annotate(v, tmap) : JSON.stringify(v);
}

/** Ticket ids get their live status: 20261230-77aa01bc (open). */
function annotate(s: string, tmap: Map<string, string>): string {
  return s.replace(TICKET_ID_RE, (id) => (tmap.has(id) ? `${id} (${tmap.get(id)})` : id));
}

function headline(e: { name: string; n: number; at: string; actor: string; kind: string; title: string }, withName: boolean): string {
  return `${withName ? `${e.name} ` : ""}#${String(e.n).padEnd(4)} ${local(e.at)}  ${e.actor.padEnd(14)} ${(e.kind || "—").padEnd(12)} ${e.title}`;
}

function renderEntry(e: Entry, withName: boolean): string {
  const rest: Record<string, Json> = {};
  for (const [k, v] of Object.entries(e.entry)) if (k !== "title" && k !== "kind") rest[k] = v as Json;
  const lines = render(rest, "  ", new Map());
  return [headline(e, withName), ...lines].join("\n");
}

function compact(v: unknown): string {
  const one = JSON.stringify(v);
  return one.length <= 160 ? one : pretty(v);
}

function indent(s: string, ind: string): string {
  return s.split("\n").map((l) => ind + l).join("\n");
}

function split(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}
