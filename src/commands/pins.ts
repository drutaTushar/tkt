import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { STREAM_RE } from "../ledger/event";
import { print } from "../out";
import { listName, pinLists, readPins, writePins, type PinList } from "../pins";
import { Tickets } from "../tickets";

/**
 * tkt pin <ID>... [--to LIST] [--note TEXT] [--json]
 * The default list is named after the actor. Pinning a pinned ticket again only
 * changes its note (when --note is given).
 */
export function cmdPin(args: string[]) {
  const flags = parseFlags(args, ["to", "note", "json"]);
  const ids = [...new Set(flags.positional)];
  if (!ids.length) throw new TktError('Usage: tkt pin <ID>... [--to LIST] [--note "why"] [--json]');
  const t = Tickets.open();
  const list = listName(flags.has("to") ? flags.get("to")! : t.writer);
  for (const id of ids) t.mustGet(id); // all or nothing
  const note = flags.get("note");
  const cur = new Map(readPins(t).pins.filter((p) => p.list === list).map((p) => [p.id, p]));
  const write = ids.filter((id) => !cur.has(id) || (note !== undefined && note !== cur.get(id)!.note));
  writePins(t, write.map((id) => ({ op: "pin", list, id, ...(note !== undefined ? { note } : {}) })));
  print({ list, pinned: write, unchanged: ids.filter((id) => !write.includes(id)) }, () => ids.map((id) =>
    !cur.has(id) ? `Pinned ${id} to ${list}` : write.includes(id) ? `Changed the note of ${id} in ${list}` : `${id} was already pinned to ${list}`).join("\n"));
}

/**
 * tkt unpin <ID>... [--from LIST] | tkt unpin --done [--from LIST] [--json]
 * Without --from, from every list. --done: the pinned tickets that are now done.
 */
export function cmdUnpin(args: string[]) {
  const flags = parseFlags(args, ["from", "done", "json"]);
  const ids = [...new Set(flags.positional)];
  if (!ids.length && !flags.has("done")) throw new TktError("Usage: tkt unpin <ID>... [--from LIST] | tkt unpin --done [--from LIST] [--json]");
  for (const id of ids) if (!STREAM_RE.test(id)) throw new TktError(`Invalid ticket id "${id}".`);
  const t = Tickets.open();
  const from = flags.has("from") ? listName(flags.get("from")!) : undefined;
  const done = new Set(flags.has("done") ? t.list().filter((i) => t.wf.done.includes(i.fields.status ?? "")).map((i) => i.id) : []);
  const hit = readPins(t).pins.filter((p) => (from === undefined || p.list === from) && (ids.includes(p.id) || done.has(p.id)));
  writePins(t, hit.map((p) => ({ op: "unpin", list: p.list, id: p.id })));
  const missing = ids.filter((id) => !hit.some((p) => p.id === id));
  print({ unpinned: hit.map(({ list, id }) => ({ list, id })), not_pinned: missing }, () => [
    ...hit.map((p) => `Unpinned ${p.id} from ${p.list}`),
    ...missing.map((id) => `${id} was not pinned${from ? ` to ${from}` : ""}`),
    ...(!hit.length && !missing.length ? [`No pinned ticket is done${from ? ` in ${from}` : ""}.`] : []),
  ].join("\n"));
}

/** tkt pins [LIST] [--json]: the pin lists, most recently changed first. */
export function cmdPins(args: string[]) {
  const flags = parseFlags(args, ["json"]);
  if (flags.positional.length > 1) throw new TktError("Usage: tkt pins [LIST] [--json]");
  const t = Tickets.open();
  const only = flags.positional[0] === undefined ? undefined : listName(flags.positional[0]);
  const lists = pinLists(t, "live", only);
  print(lists, () => {
    if (lists.length) return lists.map(renderList).join("\n\n");
    if (only === undefined) return 'Nothing is pinned. Pin a ticket with: tkt pin <ID> [--to LIST] [--note "why"]';
    const names = pinLists(t).map((l) => l.list);
    return `Nothing is pinned to ${only}.${names.length ? ` Pin lists: ${names.join(", ")}.` : ""}`;
  });
}

const local = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function renderList(l: PinList): string {
  const open = l.tickets.filter((p) => !p.done).length;
  const pad = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w));
  const rows = l.tickets.map((p) => {
    const f = p.ticket?.fields ?? {};
    const head = p.ticket
      ? `  ${p.id}  ${pad(f.status ?? "", 12)}  ${pad(f.priority ?? "", 3)}  ${pad(f.severity ?? "", 9)}  ${f.title ?? ""}`
      : `  ${p.id}  (not in the live view)`;
    return `${head.trimEnd()}\n${" ".repeat(21)}pinned ${local(p.pinned_at)} by ${p.pinned_by}${p.note ? `: ${p.note}` : ""}`;
  });
  return `${l.list}: ${l.tickets.length} pinned, ${open} not done (last change ${local(l.updated_at)})\n${rows.join("\n")}`;
}
