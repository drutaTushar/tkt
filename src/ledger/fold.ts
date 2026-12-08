import { serializeEvent, type LedgerEvent } from "./event";

// ── Fold: events → current state ──────────────────────────────────────────
//
// A stream's events form a DAG through `parents`. The fold is a pure,
// deterministic function of the *set* of events: the same events in any
// order, from any merge path, give the same state.
//
// • Order: topological, ties broken by id (= timestamp first). Writers always
//   give an event a timestamp later than its parents, so this is also
//   time order.
// • Registers (`set`, `body_is`): a write supersedes the writes to the same
//   field that it descends from. The writes nobody superseded are the
//   frontier. One distinct value → that value. Several → a conflict: the
//   latest write wins for display, the others are reported as alternatives.
//   Any later write that descends from all of them resolves it.
// • Sets (`add` / `remove`): an element is present if some add of it is not
//   an ancestor of a remove of it (observed-remove: a concurrent add wins).
// • Parents that are not in the set (events on a branch not merged here) are
//   ignored and listed in `missing`.

export interface Register {
  value: string;
  /** Event that wrote the shown value. */
  by: string;
  /** Concurrent writes with different values (present only when conflicted). */
  alternatives?: { value: string; by: string }[];
}

export interface Folded {
  stream: string;
  count: number;
  heads: string[];
  fields: Record<string, Register>;
  sets: Record<string, string[]>;
  conflicts: string[];
  missing: string[];
  first: string;
  last: string;
  warnings: string[];
}

export function fold(stream: string, input: LedgerEvent[]): { state: Folded; events: LedgerEvent[] } {
  const warnings: string[] = [];

  // Dedupe by id. Same id with different content should never happen; pick deterministically.
  const byId = new Map<string, LedgerEvent>();
  const canon = new Map<string, string>();
  for (const e of input) {
    const c = serializeEvent(e);
    const prev = canon.get(e.id);
    if (prev === undefined) { byId.set(e.id, e); canon.set(e.id, c); continue; }
    if (prev !== c) {
      warnings.push(`event ${e.id} exists with different contents`);
      if (c < prev) { byId.set(e.id, e); canon.set(e.id, c); }
    }
  }

  // Topological order (Kahn), ready set kept sorted by id.
  const ids = [...byId.keys()].sort();
  const indeg = new Map<string, number>(ids.map((id) => [id, 0]));
  const children = new Map<string, string[]>();
  const missing = new Set<string>();
  for (const id of ids) {
    for (const p of new Set(byId.get(id)!.parents)) {
      if (p === id) continue;
      if (!byId.has(p)) { missing.add(p); continue; }
      indeg.set(id, indeg.get(id)! + 1);
      (children.get(p) ?? children.set(p, []).get(p)!).push(id);
    }
  }
  const ready = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const c of children.get(id) ?? []) {
      const n = indeg.get(c)! - 1;
      indeg.set(c, n);
      if (n === 0) ready.splice(sortedIndex(ready, c), 0, c);
    }
  }
  if (order.length < ids.length) {
    warnings.push("parent cycle detected; cyclic edges ignored");
    const seen = new Set(order);
    for (const id of ids) if (!seen.has(id)) order.push(id);
  }

  // Ancestor bitsets over topological positions.
  const n = order.length;
  const pos = new Map(order.map((id, i) => [id, i]));
  const words = (n + 31) >>> 5;
  const anc = order.map(() => new Uint32Array(words));
  const hasChild = new Uint8Array(n);
  order.forEach((id, i) => {
    for (const p of byId.get(id)!.parents) {
      const j = pos.get(p);
      if (j === undefined || j >= i) continue;
      const a = anc[i]!, b = anc[j]!;
      for (let w = 0; w < words; w++) a[w]! |= b[w]!;
      a[j >>> 5]! |= 1 << (j & 31);
      hasChild[j] = 1;
    }
  });
  const isAnc = (i: number, j: number) => ((anc[j]![i >>> 5]! >>> (i & 31)) & 1) === 1;

  // Registers.
  const writes = new Map<string, { i: number; value: string }[]>();
  const push = (f: string, i: number, value: string) => (writes.get(f) ?? writes.set(f, []).get(f)!).push({ i, value });
  order.forEach((id, i) => {
    const e = byId.get(id)!;
    for (const [f, v] of Object.entries(e.set)) push(f, i, v);
    if (e.bodyIs) push(e.bodyIs, i, e.body);
  });
  const fields: Record<string, Register> = {};
  const conflicts: string[] = [];
  for (const f of [...writes.keys()].sort()) {
    const ws = writes.get(f)!;
    const frontier = ws.filter((w) => !ws.some((w2) => w2.i > w.i && isAnc(w.i, w2.i)));
    const win = frontier[frontier.length - 1]!;
    const alts = frontier.filter((w) => w !== win && w.value !== win.value);
    fields[f] = { value: win.value, by: order[win.i]! };
    if (alts.length) {
      fields[f].alternatives = alts.map((w) => ({ value: w.value, by: order[w.i]! }));
      conflicts.push(f);
    }
  }

  // Observed-remove sets.
  const adds = new Map<string, Map<string, number[]>>();
  const rems = new Map<string, Map<string, number[]>>();
  const note = (m: Map<string, Map<string, number[]>>, f: string, x: string, i: number) => {
    const fm = m.get(f) ?? m.set(f, new Map()).get(f)!;
    (fm.get(x) ?? fm.set(x, []).get(x)!).push(i);
  };
  order.forEach((id, i) => {
    const e = byId.get(id)!;
    for (const [f, xs] of Object.entries(e.add)) for (const x of xs) note(adds, f, x, i);
    for (const [f, xs] of Object.entries(e.remove)) for (const x of xs) note(rems, f, x, i);
  });
  const sets: Record<string, string[]> = {};
  for (const f of [...new Set([...adds.keys(), ...rems.keys()])].sort()) {
    const live: { x: string; i: number }[] = [];
    for (const [x, as] of adds.get(f) ?? []) {
      const rs = rems.get(f)?.get(x) ?? [];
      const alive = as.filter((a) => !rs.some((r) => r === a || isAnc(a, r)));
      if (alive.length) live.push({ x, i: alive[0]! });
    }
    sets[f] = live.sort((a, b) => a.i - b.i || (a.x < b.x ? -1 : 1)).map((e) => e.x);
  }

  // Two events that start a stream from nothing: two writers picked the same stream id.
  const roots = order.filter((id) => byId.get(id)!.parents.length === 0);
  if (roots.length > 1) warnings.push(`${roots.length} independent starts (${roots.join(", ")}): stream id collision?`);

  const heads = order.filter((_, i) => !hasChild[i]).sort();
  const events = order.map((id) => byId.get(id)!);
  return {
    state: {
      stream, count: n, heads, fields, sets, conflicts,
      missing: [...missing].sort(),
      first: order[0] ?? "", last: order[n - 1] ?? "",
      warnings,
    },
    events,
  };
}

function sortedIndex(a: string[], x: string): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (a[m]! < x) lo = m + 1; else hi = m; }
  return lo;
}

/** Current value of a field as a plain string (sets joined with ","). */
export function valueOf(s: Folded, field: string): string {
  if (field in s.sets) return s.sets[field]!.join(",");
  return s.fields[field]?.value ?? "";
}
