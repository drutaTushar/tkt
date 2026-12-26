import { appendFileSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { TktError } from "./errors";
import type { Scope } from "./ledger/ledger";
import { warn } from "./out";
import type { ListItem, Tickets } from "./tickets";

// Pins (docs/user-guide.md §11): tickets someone asked to come back to, in named
// lists. They are working memory, not ticket state, so they live outside the
// ledger: one append-only file next to the live index
// (<git-common-dir>/tkt/_tickets.pins.jsonl), shared by every worktree of the
// clone, never committed, kept by `sync --rebuild`. Pinning never changes a
// ticket's rev or history. One line per pin or unpin, the last line for a
// (list, ticket) wins; a command appends all its lines in one write, so
// concurrent writers never interleave.

export interface Pin { list: string; id: string; note: string; pinned_by: string; pinned_at: string }
export interface PinnedTicket extends Pin { done: boolean; ticket: ListItem | null }
export interface PinList { list: string; updated_at: string; tickets: PinnedTicket[] }
interface Line { at: string; actor: string; op: "pin" | "unpin"; list: string; id: string; note?: string }

const LIST_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A list name, lower-cased: letters, digits, ".", "_" and "-". */
export function listName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!LIST_NAME.test(n)) throw new TktError(`Pin list name "${name}" may only have letters, digits, ".", "_" and "-" (at most 64, starting with a letter or digit).`);
  return n;
}

export function pinsPath(t: Tickets): string {
  return t.ledger.livePath.replace(/\.db$/, "") + ".pins.jsonl";
}

/** The current pins, in the order they were first pinned, and when each list last changed. */
export function readPins(t: Tickets): { pins: Pin[]; changed: Map<string, string> } {
  let text = "";
  try { text = readFileSync(pinsPath(t), "utf8"); } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  const pins = new Map<string, Pin>();
  const changed = new Map<string, string>();
  let bad = 0;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let l: Line;
    try { l = JSON.parse(raw); } catch { bad++; continue; }
    if (typeof l?.list !== "string" || typeof l.id !== "string" || (l.op !== "pin" && l.op !== "unpin")) { bad++; continue; }
    const key = `${l.list}\0${l.id}`;
    changed.set(l.list, l.at);
    if (l.op === "unpin") { pins.delete(key); continue; }
    const cur = pins.get(key); // pinning again changes only the note
    pins.set(key, { list: l.list, id: l.id, note: l.note ?? cur?.note ?? "", pinned_by: cur?.pinned_by ?? l.actor, pinned_at: cur?.pinned_at ?? l.at });
  }
  if (bad) warn(`${pinsPath(t)}: ${bad} unreadable line(s) skipped.`);
  return { pins: [...pins.values()], changed };
}

export function writePins(t: Tickets, lines: Pick<Line, "op" | "list" | "id" | "note">[]): void {
  if (!lines.length) return;
  const path = pinsPath(t);
  const head = { at: new Date().toISOString(), actor: t.writer };
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, lines.map((l) => JSON.stringify({ ...head, ...l })).join("\n") + "\n");
}

/**
 * Every list (or only `only`), most recently changed first; in each, the tickets
 * not done first, then the most recently pinned. `ticket` is the list item, or
 * null when the ticket is not in this view.
 */
export function pinLists(t: Tickets, scope: Scope = "live", only?: string): PinList[] {
  const { pins, changed } = readPins(t);
  const items = new Map(t.list(scope).map((i) => [i.id, i]));
  const lists = new Map<string, PinnedTicket[]>();
  for (const p of pins) {
    if (only !== undefined && p.list !== only) continue;
    const ticket = items.get(p.id) ?? null;
    const done = !!ticket && t.wf.done.includes(ticket.fields.status ?? "");
    lists.set(p.list, [...(lists.get(p.list) ?? []), { ...p, done, ticket }]);
  }
  return [...lists].map(([list, tickets]) => ({
    list, updated_at: changed.get(list) ?? "",
    tickets: tickets.sort((a, b) => Number(a.done) - Number(b.done) || b.pinned_at.localeCompare(a.pinned_at)),
  })).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.list.localeCompare(b.list));
}
