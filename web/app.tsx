import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  collectionOf, failingIn, isPlain, isStatusKey, kindHue, label, orderSections, passFailOf, phaseTones, placeOf, previewOf, roleOf, scalarText, short, toneOf, TONE_MARK,
  type Display, type PassFail, type Role, type SectionHint, type Tone,
} from "./ws-render";

// The tkt web interface (docs/tkt-v2-spec.md §6.3): board, list, reports,
// ticket and new-ticket pages over the HTTP API, with pins and workstreams shown (not changed) everywhere. Routing is in the URL hash and every
// request path is relative, so the page works under any proxy prefix.
// Ticket text is only ever inserted as text (React escapes it); links in it
// are made clickable, markdown is not rendered.

// ── Types (the contract's JSON shapes, docs/factory-contract.md §5.3) ──────

interface Workflow { claimable: string[]; claimed: string; released: string; done: string[] }
interface Meta {
  project: { name: string }; version: string; actor: string; branch: string; worktree: string; uncommitted: number | null;
  config: {
    types: string[]; statuses: string[]; severities: string[]; priorities: string[]; components: string[];
    labels: string[]; environments: string[]; team: string[]; defaults: Record<string, string>; workflow: Workflow;
  };
}
interface Item {
  id: string; rev: number; fields: Record<string, string>; sets: Record<string, string[]>;
  conflicts: string[]; unmerged: boolean; created_at: string; updated_at: string;
}
interface Provenance { event: string; actor: string; at: string; branches: string[]; here: boolean }
interface Alternative { value: string; actor: string; event: string; branches: string[] }
interface Entry {
  event: string; at: string; actor: string; op: string; set: Record<string, string>;
  add: Record<string, string[]>; remove: Record<string, string[]>; body: string; body_is?: string; branches: string[]; here: boolean;
}
interface Ticket {
  id: string; rev: number; fields: Record<string, string>; sets: Record<string, string[]>; reporter: string;
  created_at: string; updated_at: string; written_by: Record<string, Provenance>; conflicts: Record<string, Alternative[]>;
  warnings: string[]; timeline: Entry[];
}
interface Change { rev: number; actor: string | null; op: string | null; summary: string }
interface Param { name: string; default: string; choices: string[] }
interface ReportInfo { template: string; source: string; title: string; params: Param[] }
type Row = Record<string, unknown>;
interface Report extends ReportInfo {
  params: (Param & { value: string })[]; sections: Record<string, Row[]>;
  layout: ({ text: string } | { section: string })[]; markdown: string;
}
type Scope = "live" | "branch";
interface Pin { list: string; id: string; note: string; pinned_by: string; pinned_at: string }
interface PinList { list: string; updated_at: string; tickets: Pin[] }

// ── API ─────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(public status: number, message: string, public changes: Change[] = []) { super(message); }
}

async function call<T>(method: string, path: string, body?: unknown, rev?: number): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (rev !== undefined) headers["if-match"] = `"${rev}"`;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText, data.changes ?? []);
  return data as T;
}

function explain(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 409) {
      const what = e.changes.map((c) => `${c.actor ?? "?"} ${c.op ?? ""} ${c.summary}`.trim()).join("; ");
      return `Someone changed this meanwhile${what ? `: ${what}` : ""}. Nothing was saved; the page now shows the latest state.`;
    }
    if (e.status === 503) return "tkt is busy (another write holds the lock). Nothing was saved; try again.";
    return e.message;
  }
  return String((e as Error)?.message ?? e);
}

// ── Small helpers ───────────────────────────────────────────────────────────

const when = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** Text with clickable links; everything else stays text. */
function Text({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"'()]+)/g);
  return <>{parts.map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noopener noreferrer">{p}</a> : <Fragment key={i}>{p}</Fragment>))}</>;
}

function Branches({ branches, here }: { branches: string[]; here: boolean }) {
  if (here) return null;
  return <span className="badge unmerged" title="Not merged into this checkout yet">⎇ {branches.join(", ") || "elsewhere"}</span>;
}

function useHash(): string[] {
  const read = () => location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => setParts(read());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return parts;
}

/**
 * Run `fn` `delay` ms after a request, never two at once; requests that arrive
 * while it runs cause exactly one more run. Unlike a debounce, it cannot be
 * starved by a steady stream of change events.
 */
function useCoalesced(fn: () => Promise<unknown>, delay: number): () => void {
  const f = useRef(fn);
  f.current = fn;
  const st = useRef({ timer: null as ReturnType<typeof setTimeout> | null, running: false, dirty: false });
  useEffect(() => () => { if (st.current.timer) clearTimeout(st.current.timer); }, []);
  return useCallback(() => {
    const s = st.current;
    s.dirty = true;
    const schedule = () => {
      if (s.timer || s.running || !s.dirty) return;
      s.timer = setTimeout(async () => {
        s.timer = null;
        s.dirty = false;
        s.running = true;
        try { await f.current(); } catch {} finally { s.running = false; schedule(); }
      }, delay);
    };
    schedule();
  }, [delay]);
}

function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try { const s = localStorage.getItem(`tkt.${key}`); return s === null ? initial : JSON.parse(s); } catch { return initial; }
  });
  const set = useCallback((x: T) => { setV(x); try { localStorage.setItem(`tkt.${key}`, JSON.stringify(x)); } catch {} }, [key]);
  return [v, set];
}

// ── App ─────────────────────────────────────────────────────────────────────

type Conn = "connecting" | "live" | "reconnecting";

function App() {
  const route = useHash();
  const [meta, setMeta] = useState<Meta | null>(null);
  const [scope, setScope] = useStored<Scope>("scope", "live");
  const [items, setItems] = useState<Item[]>([]);
  const [conn, setConn] = useState<Conn>("connecting");
  const [notice, setNotice] = useState<string | null>(null);
  const [bumps, setBumps] = useState<Record<string, { n: number; actor: string | null }>>({});
  const [fatal, setFatal] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // counts change events: the reports page reloads on it
  const [pinLists, setPinLists] = useState<PinList[]>([]);
  const [wsList, setWsList] = useState<WsSummary[]>([]);
  const [wsTick, setWsTick] = useState(0); // counts workstream changes and ticket changes: workstream pages reload on it
  const [storedFilters, setFilters] = useStored<Filters>("filters", NO_FILTERS);
  const filters = { ...NO_FILTERS, ...storedFilters }; // settings saved by an older page lack the newer filters
  const listSeq = useRef(0); // only the newest response is shown

  const loadMeta = useCallback(() => call<Meta>("GET", "api/meta").then(setMeta), []);
  const loadList = useCallback(async () => {
    const n = ++listSeq.current;
    const r = await call<{ cursor: string; tickets: Item[] }>("GET", `api/tickets?scope=${scope}`);
    if (n === listSeq.current) setItems(r.tickets);
    return r.cursor;
  }, [scope]);
  const refresh = useCoalesced(() => Promise.all([loadList(), loadMeta()]), 250);
  const loadPins = useCallback(() => call<PinList[]>("GET", "api/pins").then(setPinLists).catch(() => {}), []);
  const loadWs = useCallback(() => call<WsSummary[]>("GET", `api/ws?all=1&scope=${scope}`).then(setWsList).catch(() => {}), [scope]);
  const wsReload = useCoalesced(loadWs, 300);
  const wsCtx = useMemo(() => {
    const byTicket = new Map<string, string[]>();
    for (const w of wsList) for (const id of w.tickets) byTicket.set(id, [...(byTicket.get(id) ?? []), w.name]);
    return { byTicket, items: new Map(items.map((i) => [i.id, i])) };
  }, [wsList, items]);
  const pins = useMemo(() => {
    const byId = new Map<string, Pin[]>();
    for (const l of pinLists) for (const p of l.tickets) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
    return { byId, lists: pinLists.map((l) => l.list) };
  }, [pinLists]);

  useEffect(() => { loadMeta().catch((e) => setFatal(explain(e))); }, [loadMeta]);
  useEffect(() => { loadPins(); }, [loadPins]);
  useEffect(() => { loadWs(); }, [loadWs]);

  useEffect(() => {
    let es: EventSource | null = null;
    let closed = false;
    loadList().then((cursor) => {
      if (closed) return;
      es = new EventSource(`api/events?since=${encodeURIComponent(cursor)}`);
      es.onopen = () => { setConn("live"); loadPins(); };
      es.addEventListener("pins", () => loadPins());
      es.addEventListener("ws", () => { setWsTick((n) => n + 1); wsReload(); });
      es.onerror = () => setConn("reconnecting");
      es.onmessage = (m) => {
        const d = JSON.parse(m.data) as { ticket: string; actor: string | null };
        setBumps((b) => ({ ...b, [d.ticket]: { n: (b[d.ticket]?.n ?? 0) + 1, actor: d.actor } }));
        setTick((n) => n + 1);
        setWsTick((n) => n + 1);
        refresh();
      };
      es.addEventListener("reset", () => {
        setBumps((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, { ...v, n: v.n + 1 }])));
        setTick((n) => n + 1);
        setWsTick((n) => n + 1);
        refresh();
        loadPins();
        wsReload();
      });
    }).catch((e) => setFatal(explain(e)));
    return () => { closed = true; es?.close(); };
  }, [loadList, refresh, loadPins, wsReload]);

  if (fatal) return <div className="fatal">Cannot reach tkt: {fatal}</div>;
  if (!meta) return <div className="loading">Loading…</div>;

  const page = route[0] ?? "";
  let body: ReactNode;
  if (page === "t" && route[1]) {
    body = <TicketPage key={`${route[1]}:${scope}`} id={route[1]} scope={scope} meta={meta} bump={bumps[route[1]]} onSaved={refresh} />;
  } else if (page === "reports") {
    body = <Reports meta={meta} scope={scope} tick={tick} name={route[1] || "activity"} />;
  } else if (page === "ws" && route[1]) {
    body = <WorkstreamPage key={`${route[1]}:${scope}`} name={route[1]} entry={route[2] ? Number(route[2]) : undefined} scope={scope} tick={wsTick} />;
  } else if (page === "ws") {
    body = <WorkstreamList scope={scope} tick={wsTick} />;
  } else if (page === "new") {
    body = <NewTicket meta={meta} onCreated={(id) => { refresh(); location.hash = `#/t/${id}`; }} />;
  } else {
    body = <Overview meta={meta} items={items} mode={page === "list" ? "list" : "board"} scope={scope} f={filters} setF={setFilters} pins={pins} onSaved={refresh} setNotice={setNotice} />;
  }
  const done = meta.config.workflow.done;
  const openPins = items.filter((i) => pins.byId.has(i.id) && !done.includes(i.fields.status ?? "")).length;

  return (
    <PinsCtx.Provider value={pins.byId}><WsCtx.Provider value={wsCtx}><DoneCtx.Provider value={meta.config.workflow.done}>
      <header className="top">
        <a className="brand" href="#/">{meta.project.name}</a>
        <nav>
          <a href="#/" className={page === "" ? "on" : ""}>Board</a>
          <a href="#/list" className={page === "list" ? "on" : ""}>List</a>
          <a href="#/ws" className={page === "ws" ? "on" : ""}>Workstreams</a>
          <a href="#/reports" className={page === "reports" ? "on" : ""}>Reports</a>
        </nav>
        <div className="scope" role="group" aria-label="View">
          <button className={scope === "live" ? "on" : ""} onClick={() => setScope("live")} title="Every worktree and unmerged branch on this machine">Live</button>
          <button className={scope === "branch" ? "on" : ""} onClick={() => setScope("branch")} title="Only what is in this checkout">Branch: {meta.branch || "?"}</button>
        </div>
        <GoTo meta={meta} items={items} ws={wsList} />
        <span className="spacer" />
        {openPins ? (
          <button className="pill pin" title={`${openPins} pinned ticket(s) not done yet: list them`}
            onClick={() => { setFilters({ ...NO_FILTERS, pinned: NONE, status: NONE }); location.hash = "#/list"; }}>📌 {openPins} pinned</button>
        ) : null}
        {meta.uncommitted ? <span className="pill warn" title={`In ${meta.worktree}: commit them with git add .tickets`}>{meta.uncommitted} uncommitted ticket change(s)</span> : null}
        <span className={`conn ${conn}`} title="Live updates">{conn === "live" ? "● live" : conn === "connecting" ? "○ connecting" : "○ reconnecting"}</span>
        <span className="who" title="Changes you make are recorded as this actor">{meta.actor}</span>
        <a className="button primary" href="#/new">New ticket</a>
      </header>
      {notice ? <div className="notice" role="status">{notice} <button onClick={() => setNotice(null)}>Dismiss</button></div> : null}
      <main>{body}</main>
    </DoneCtx.Provider></WsCtx.Provider></PinsCtx.Provider>
  );
}

// ── Pins (tkt pin / unpin / pins: changed by agents and the CLI, shown here) ──

const PinsCtx = createContext<Map<string, Pin[]>>(new Map());
const pinText = (p: Pin) => `Pinned to ${p.list} by ${p.pinned_by}, ${when(p.pinned_at)}${p.note ? `: ${p.note}` : ""}`;

function Pinned({ id }: { id: string }) {
  const pins = useContext(PinsCtx).get(id) ?? [];
  if (!pins.length) return null;
  return (
    <div className="pinned" title={`Pins are changed with tkt pin and tkt unpin ${id}`}>
      {pins.map((p) => (
        <div key={p.list}>📌 Pinned to <b>{p.list}</b> by {p.pinned_by}, {when(p.pinned_at)}{p.note ? <>: <Text text={p.note} /></> : null}</div>
      ))}
    </div>
  );
}

// ── Go to a ticket ──────────────────────────────────────────────────────────

const GOTO_SHOWN = 50;

/**
 * The top bar's search, on every page: matching workstreams, then matching tickets (not done
 * first, then the most recently changed) drop down under it; Enter or a click opens one. "/" focuses it.
 */
function GoTo({ meta, items, ws }: { meta: Meta; items: Item[]; ws: WsSummary[] }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLInputElement>(null);
  const done = meta.config.workflow.done;
  const hits = useMemo(() => !q.trim() ? [] : items.filter((i) => matches(i, q)).sort((a, b) =>
    Number(done.includes(a.fields.status ?? "")) - Number(done.includes(b.fields.status ?? "")) ||
    b.updated_at.localeCompare(a.updated_at)), [items, q, done]);
  const shown = hits.slice(0, GOTO_SHOWN);
  const wsHits = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return !words.length ? [] : ws.filter((w) => { const s = `${w.name} ${w.title}`.toLowerCase(); return words.every((x) => s.includes(x)); }).slice(0, 5);
  }, [ws, q]);
  type Row = { key: string; ws?: WsSummary; item?: Item };
  const rows: Row[] = [...wsHits.map((w) => ({ key: `ws-${w.name}`, ws: w })), ...shown.map((i) => ({ key: i.id, item: i }))];
  const cur = Math.min(at, rows.length - 1);
  const listed = open && q.trim() !== "";

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as Element).closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      box.current?.focus();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, []);
  useEffect(() => { if (listed && rows[cur]) document.getElementById(`goto-${rows[cur]!.key}`)?.scrollIntoView({ block: "nearest" }); }, [listed, cur, rows.length]); // eslint-disable-line

  const go = (r: Row | undefined) => {
    if (!r) return;
    location.hash = r.ws ? `#/ws/${encodeURIComponent(r.ws.name)}` : `#/t/${encodeURIComponent(r.item!.id)}`;
    setQ("");
    box.current?.blur();
  };
  return (
    <div className="goto">
      <input ref={box} type="search" placeholder="Go to ticket (/)" aria-label="Go to ticket" role="combobox"
        aria-expanded={listed} aria-controls="goto-list" aria-activedescendant={listed && rows[cur] ? `goto-${rows[cur]!.key}` : undefined}
        value={q} onChange={(e) => { setQ(e.target.value); setAt(0); setOpen(true); }}
        onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setAt(Math.min(cur + 1, rows.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setAt(Math.max(cur - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); go(rows[cur]); }
          else if (e.key === "Escape") { e.preventDefault(); if (q) setQ(""); else box.current?.blur(); }
        }} />
      {listed ? (
        <ul id="goto-list" role="listbox" className="goto-list" onMouseDown={(e) => e.preventDefault()}>
          {rows.map((r, k) => r.ws ? (
            <li key={r.key} id={`goto-${r.key}`} role="option" aria-selected={k === cur} className={k === cur ? "on" : ""}
              onMouseEnter={() => setAt(k)} onClick={() => go(r)}>
              <span className="id">{r.ws.name}</span>
              <span className="t">{r.ws.title || "(journal only)"}</span>
              <span className="pill ws">workstream</span>
            </li>
          ) : (
            <li key={r.key} id={`goto-${r.key}`} role="option" aria-selected={k === cur}
              className={`${k === cur ? "on" : ""} ${done.includes(r.item!.fields.status ?? "") ? "done" : ""}`}
              onMouseEnter={() => setAt(k)} onClick={() => go(r)}>
              <span className="id">{r.item!.id}</span>
              <span className="t">{r.item!.fields.title || "(untitled)"}</span>
              <span className="pill">{r.item!.fields.status}</span>
            </li>
          ))}
          {!rows.length ? <li className="empty">No ticket matches</li> : null}
          {hits.length > shown.length ? <li className="hint">{hits.length - shown.length} more: add a word to narrow it down</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

// ── Board and list ──────────────────────────────────────────────────────────

interface Filters {
  q: string; status: string; priority: string; severity: string; assignee: string; component: string; label: string; type: string; flags: string;
  pinned: string; // a list name, or NONE: pinned to any list
}
const NO_FILTERS: Filters = { q: "", status: "", priority: "", severity: "", assignee: "", component: "", label: "", type: "", flags: "", pinned: "" };
const NONE = "\0"; // the extra choice of a filter: "unassigned", "not done"

/** Does a status pass the status filter? NONE means "not done": any status outside workflow.done. */
function statusMatches(f: Filters, status: string, meta: Meta): boolean {
  return !f.status || (f.status === NONE ? !meta.config.workflow.done.includes(status) : status === f.status);
}

/** Does a ticket match a search? Every word must appear in its id or title, in any order and case. */
function matches(i: Item, q: string): boolean {
  const text = `${i.id} ${i.fields.title ?? ""}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

function applyFilters(items: Item[], f: Filters, meta: Meta, pins: Map<string, Pin[]>): Item[] {
  return items.filter((i) =>
    matches(i, f.q) &&
    statusMatches(f, i.fields.status ?? "", meta) &&
    (!f.priority || i.fields.priority === f.priority) &&
    (!f.severity || i.fields.severity === f.severity) &&
    (!f.assignee || (f.assignee === NONE ? !i.fields.assignee : i.fields.assignee === f.assignee)) &&
    (!f.component || i.fields.component === f.component) &&
    (!f.type || i.fields.type === f.type) &&
    (!f.label || (i.sets.labels ?? []).includes(f.label)) &&
    (f.flags !== "conflicted" || i.conflicts.length > 0) &&
    (f.flags !== "unmerged" || i.unmerged) &&
    (!f.pinned || (f.pinned === NONE ? pins.has(i.id) : (pins.get(i.id) ?? []).some((p) => p.list === f.pinned))));
}

function FilterBar({ meta, items, lists, f, set }: { meta: Meta; items: Item[]; lists: string[]; f: Filters; set: (f: Filters) => void }) {
  const c = meta.config;
  const assignees = [...new Set([...c.team, ...items.map((i) => i.fields.assignee ?? "").filter(Boolean)])].sort();
  // The config's values in its order, then any value a ticket has that the config no longer lists.
  const valuesOf = (list: string[], field: string) =>
    [...list, ...[...new Set(items.map((i) => i.fields[field] ?? ""))].filter((v) => v && !list.includes(v)).sort()];
  // Every choice names its filter, so a set filter still says what it is ("Priority: P1").
  const sel = (key: keyof Filters, label: string, values: string[], extra?: string) => (
    <select aria-label={label} value={f[key]} onChange={(e) => set({ ...f, [key]: e.target.value })}>
      <option value="">{label}: any</option>
      {extra ? <option value={NONE}>{label}: {extra}</option> : null}
      {values.map((v) => <option key={v} value={v}>{label}: {v}</option>)}
    </select>
  );
  return (
    <div className="filters">
      <input type="search" placeholder="Filter by id or title" value={f.q} onChange={(e) => set({ ...f, q: e.target.value })} />
      {sel("status", "Status", valuesOf(c.statuses, "status"), "not done")}
      {sel("priority", "Priority", valuesOf(c.priorities, "priority"))}
      {sel("severity", "Severity", valuesOf(c.severities, "severity"))}
      {sel("assignee", "Assignee", assignees, "unassigned")}
      {sel("component", "Component", c.components)}
      {sel("label", "Label", c.labels)}
      {sel("type", "Type", c.types)}
      <select aria-label="Show" value={f.flags} onChange={(e) => set({ ...f, flags: e.target.value })}>
        <option value="">All tickets</option>
        <option value="conflicted">⚠ Conflicted only</option>
        <option value="unmerged">⎇ Not merged here only</option>
      </select>
      {lists.length || f.pinned ? (
        <select aria-label="Pinned" value={f.pinned} onChange={(e) => set({ ...f, pinned: e.target.value })}>
          <option value="">Pinned or not</option>
          <option value={NONE}>📌 Pinned, any list</option>
          {[...lists, ...(f.pinned && f.pinned !== NONE && !lists.includes(f.pinned) ? [f.pinned] : [])].map((l) => <option key={l} value={l}>📌 {l}</option>)}
        </select>
      ) : null}
      {JSON.stringify(f) !== JSON.stringify(NO_FILTERS) ? <button onClick={() => set(NO_FILTERS)}>Clear</button> : null}
    </div>
  );
}

function Badges({ item }: { item: Item }) {
  const pins = useContext(PinsCtx).get(item.id) ?? [];
  return (
    <>
      {pins.map((p) => <span key={p.list} className="badge pin" title={pinText(p)}>📌 {p.list}</span>)}
      {item.conflicts.length ? <span className="badge conflict" title={`Conflicted: ${item.conflicts.join(", ")}`}>⚠ {item.conflicts.join(", ")}</span> : null}
      {item.unmerged ? <span className="badge unmerged" title="Some changes are not merged into this checkout yet">⎇ unmerged</span> : null}
    </>
  );
}

function Overview({ meta, items, mode, scope, f, setF, pins, onSaved, setNotice }: {
  meta: Meta; items: Item[]; mode: "board" | "list"; scope: Scope; f: Filters; setF: (f: Filters) => void;
  pins: { byId: Map<string, Pin[]>; lists: string[] }; onSaved: () => void; setNotice: (s: string | null) => void;
}) {
  const shown = useMemo(() => applyFilters(items, f, meta, pins.byId), [items, JSON.stringify(f), meta, pins]);
  return (
    <>
      <FilterBar meta={meta} items={items} lists={pins.lists} f={f} set={setF} />
      {scope === "branch" ? <p className="hint">Showing only what is in this checkout ({meta.branch}). Switch to Live to include other worktrees and unmerged branches.</p> : null}
      {mode === "board"
        ? <Board meta={meta} items={shown} column={(s) => statusMatches(f, s, meta)} onSaved={onSaved} setNotice={setNotice} />
        : <ListTable meta={meta} items={shown} />}
    </>
  );
}

function Board({ meta, items, column, onSaved, setNotice }: {
  meta: Meta; items: Item[]; column: (status: string) => boolean; onSaved: () => void; setNotice: (s: string | null) => void;
}) {
  const c = meta.config;
  const [collapsed, setCollapsed] = useStored<Record<string, boolean>>("collapsed", Object.fromEntries(c.workflow.done.map((s) => [s, true])));
  const [moving, setMoving] = useState<Record<string, string>>({}); // id → status shown while saving
  const [over, setOver] = useState<string | null>(null);
  const rank = (list: string[], v?: string) => { const k = list.indexOf(v ?? ""); return k < 0 ? 999 : k; };
  // One column per status the status filter lets through.
  const statuses = [...c.statuses, ...[...new Set(items.map((i) => i.fields.status ?? ""))].filter((s) => s && !c.statuses.includes(s))]
    .filter(column);

  const drop = async (status: string, id: string) => {
    setOver(null);
    const item = items.find((i) => i.id === id);
    if (!item || item.fields.status === status) return;
    setMoving((m) => ({ ...m, [id]: status }));
    try {
      await call("PATCH", `api/tickets/${encodeURIComponent(id)}`, { set: { status } }, item.rev);
      setNotice(null);
    } catch (e) {
      setNotice(`${id}: ${explain(e)}`);
    } finally {
      setMoving((m) => { const n = { ...m }; delete n[id]; return n; });
      onSaved();
    }
  };

  return (
    <div className="board">
      {statuses.map((s) => {
        const cards = items.filter((i) => (moving[i.id] ?? i.fields.status) === s)
          .sort((a, b) => rank(c.priorities, a.fields.priority) - rank(c.priorities, b.fields.priority) ||
            rank(c.severities, a.fields.severity) - rank(c.severities, b.fields.severity) || a.created_at.localeCompare(b.created_at));
        const closed = collapsed[s];
        return (
          <section key={s} className={`column ${over === s ? "over" : ""} ${closed ? "collapsed" : ""}`}
            onDragOver={(e) => { e.preventDefault(); setOver(s); }} onDragLeave={() => setOver(null)}
            onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (id) drop(s, id); }}>
            <h2>
              <button className="link" onClick={() => setCollapsed({ ...collapsed, [s]: !closed })} title={closed ? "Show" : "Hide"}>{closed ? "▸" : "▾"}</button>
              {s} <span className="count">{cards.length}</span>
            </h2>
            {closed ? null : cards.map((i) => (
              <a key={i.id} href={`#/t/${encodeURIComponent(i.id)}`} className={`card ${moving[i.id] ? "saving" : ""}`} draggable
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", i.id); e.dataTransfer.effectAllowed = "move"; }}>
                <div className="card-title">{i.fields.title || "(untitled)"}</div>
                <div className="card-meta">
                  <span className="id">{i.id}</span>
                  {i.fields.priority ? <span className="pill">{i.fields.priority}</span> : null}
                  {i.fields.severity ? <span className={`pill sev-${(i.fields.severity ?? "").toLowerCase()}`}>{i.fields.severity}</span> : null}
                  {i.fields.assignee ? <span className="who">{i.fields.assignee}</span> : null}
                </div>
                <div className="card-meta">
                  {(i.sets.labels ?? []).map((l) => <span key={l} className="chip">{l}</span>)}
                  <Badges item={i} />
                </div>
              </a>
            ))}
          </section>
        );
      })}
    </div>
  );
}

const COLUMNS: [string, string][] = [
  ["id", "ID"], ["title", "Title"], ["type", "Type"], ["status", "Status"], ["severity", "Severity"], ["priority", "Priority"],
  ["component", "Component"], ["assignee", "Assignee"], ["labels", "Labels"], ["updated_at", "Updated"],
];

function ListTable({ meta, items }: { meta: Meta; items: Item[] }) {
  const [sort, setSort] = useStored<{ key: string; dir: number }>("sort", { key: "priority", dir: 1 });
  const c = meta.config;
  const order: Record<string, string[]> = { status: c.statuses, severity: c.severities, priority: c.priorities };
  const val = (i: Item, k: string): string | number => {
    if (k === "id") return i.id;
    if (k === "updated_at") return i.updated_at;
    if (k === "labels") return (i.sets.labels ?? []).join(",");
    const v = i.fields[k] ?? "";
    if (order[k]) { const r = order[k]!.indexOf(v); return r < 0 ? 999 : r; }
    return v.toLowerCase();
  };
  const rows = [...items].sort((a, b) => {
    const x = val(a, sort.key), y = val(b, sort.key);
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir || a.id.localeCompare(b.id);
  });
  return (
    <table className="list">
      <thead>
        <tr>
          <th />
          {COLUMNS.map(([k, label]) => (
            <th key={k}><button className="link" onClick={() => setSort({ key: k, dir: sort.key === k ? -sort.dir : 1 })}>
              {label}{sort.key === k ? (sort.dir > 0 ? " ▴" : " ▾") : ""}</button></th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((i) => (
          <tr key={i.id} onClick={() => { location.hash = `#/t/${encodeURIComponent(i.id)}`; }}>
            <td className="marks"><Badges item={i} /></td>
            <td className="id">{i.id}</td>
            <td><a href={`#/t/${encodeURIComponent(i.id)}`}>{i.fields.title || "(untitled)"}</a></td>
            {["type", "status", "severity", "priority", "component", "assignee"].map((k) => <td key={k}>{i.fields[k]}</td>)}
            <td>{(i.sets.labels ?? []).map((l) => <span key={l} className="chip">{l}</span>)}</td>
            <td className="when">{when(i.updated_at)}</td>
          </tr>
        ))}
        {rows.length === 0 ? <tr><td colSpan={COLUMNS.length + 1} className="empty">No tickets match.</td></tr> : null}
      </tbody>
    </table>
  );
}

// ── Reports ─────────────────────────────────────────────────────────────────

/** Config lists for parameters named like a ticket field: a choice instead of free text. */
const PARAM_VALUES: Record<string, keyof Meta["config"]> = {
  component: "components", severity: "severities", priority: "priorities", type: "types", status: "statuses",
  environment: "environments", label: "labels", assignee: "team", reporter: "team", actor: "team",
};
const TICKET_ID = /^\d{8}-[0-9a-f]{8}$/;

/**
 * A report (src/report.ts): the same rows `tkt report --json` gives, laid
 * out by its Markdown file. Parameters are remembered per report; the page
 * reloads when tickets change.
 */
function Reports({ meta, scope, tick, name }: { meta: Meta; scope: Scope; tick: number; name: string }) {
  const [list, setList] = useState<ReportInfo[] | null>(null);
  const [stored, setStored] = useStored<Record<string, Record<string, string>>>("reports", {});
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const info = list?.find((x) => x.template === name);
  const values = stored[name] ?? {};
  const missing = info?.params.filter((p) => !p.default && !values[p.name]?.trim()) ?? [];
  const query = new URLSearchParams({ ...values, scope }).toString();

  useEffect(() => { call<ReportInfo[]>("GET", "api/reports").then(setList).catch((e) => setError(explain(e))); }, []);

  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!info || missing.length) return;
    const n = ++seq.current;
    try {
      const x = await call<Report>("GET", `api/reports/${encodeURIComponent(name)}?${query}`);
      if (n === seq.current) { setR(x); setError(null); }
    } catch (e) {
      if (n === seq.current) { setR(null); setError(explain(e)); }
    }
  }, [name, query, info, missing.length]);
  const reload = useCoalesced(load, 300);
  useEffect(() => { setCopied(null); load(); }, [load]);
  useEffect(() => { if (tick) reload(); }, [tick, reload]);

  const set = (param: string, v: string) => setStored({ ...stored, [name]: { ...values, [param]: v } });
  const copy = async () => {
    if (!r) return;
    try { await navigator.clipboard.writeText(r.markdown); setCopied("Copied as Markdown."); }
    catch { setCopied("The browser did not allow copying; use tkt report on the command line."); }
  };

  const control = (p: Param) => {
    const v = values[p.name] ?? "";
    const known = PARAM_VALUES[p.name] ? (meta.config[PARAM_VALUES[p.name]!] as string[]) : [];
    const choices = p.choices.length ? p.choices : known;
    if (choices.length) {
      return (
        <select key={p.name} aria-label={p.name} value={v || p.default} onChange={(e) => set(p.name, e.target.value)}>
          {p.default ? null : <option value="">{p.name}: choose…</option>}
          {choices.map((c) => <option key={c} value={c}>{p.name}: {c}</option>)}
        </select>
      );
    }
    const numeric = /^\d+$/.test(p.default);
    return (
      <label key={p.name} className="param">{p.name}
        <input className="small" type={numeric ? "number" : "text"} min={numeric ? 1 : undefined} value={v} placeholder={p.default}
          onChange={(e) => set(p.name, e.target.value)} />
      </label>
    );
  };

  const shown = r && r.template === name ? r : null;
  return (
    <div className="report">
      <div className="filters">
        <select aria-label="Report" value={name} onChange={(e) => { location.hash = `#/reports/${encodeURIComponent(e.target.value)}`; }}>
          {(list ?? []).map((x) => <option key={x.template} value={x.template}>Report: {x.template}{x.source === "project" ? " (this project)" : ""}</option>)}
          {list && !info ? <option value={name}>Report: {name}</option> : null}
        </select>
        {info?.params.map(control)}
        {Object.keys(values).length ? <button onClick={() => setStored({ ...stored, [name]: {} })}>Defaults</button> : null}
        <span className="spacer" />
        {shown ? <button onClick={copy} title="The same text as tkt report prints">Copy Markdown</button> : null}
      </div>
      {copied ? <p className="hint">{copied}</p> : null}
      {list && !info ? <p className="error">No report named "{name}".</p> : null}
      {missing.length ? <p className="hint">Choose {missing.map((p) => p.name).join(", ")} to run this report.</p> : null}
      {error && !missing.length ? <p className="error">{error}</p> : null}
      {scope === "branch" ? <p className="hint">Counting only what is in this checkout ({meta.branch}).</p> : null}
      {shown && !missing.length ? shown.layout.map((b, i) => "section" in b
        ? <ReportTable key={i} rows={shown.sections[b.section] ?? []} />
        : <ReportText key={i} text={b.text} />) : null}
      {shown && !missing.length ? <p className="hint">Agents get the same rows with: tkt report --template {name}{shown.params.map((p) => ` --${p.name} ${p.value}`).join("")} --json</p> : null}
    </div>
  );
}

/** The Markdown file's text between tables: headings and paragraphs only; nothing else is interpreted. */
function ReportText({ text }: { text: string }) {
  return <>{text.split(/\n\s*\n/).map((para, i) => {
    const p = para.trim();
    const h = /^(#{1,3})\s+(.*)$/s.exec(p);
    if (h) return h[1]!.length === 1 ? <h1 key={i}>{h[2]}</h1> : <h2 key={i}>{h[2]}</h2>;
    const em = /^_(.*)_$/s.exec(p);
    return em ? <p key={i} className="hint">{em[1]}</p> : <p key={i}><Text text={p} /></p>;
  })}</>;
}

/** A section's rows. Ticket ids (and the title next to one) link to the ticket; a column of counts gets bars, so the busy rows stand out. */
function ReportTable({ rows }: { rows: Row[] }) {
  if (!rows.length) return <p className="empty">None</p>;
  const cols = Object.keys(rows[0]!);
  const max: Record<string, number> = {};
  if (rows.length > 1) {
    for (const c of cols) {
      if (rows.every((x) => typeof x[c] === "number")) max[c] = Math.max(...rows.map((x) => x[c] as number));
    }
  }
  const cell = (row: Row, c: string, v: unknown) => {
    const link = (id: string, text: string, cls?: string) => <a className={cls} href={`#/t/${encodeURIComponent(id)}`}>{text}</a>;
    if (typeof v === "string" && TICKET_ID.test(v)) return link(v, v, "id");
    if (c === "title" && typeof v === "string" && typeof row.id === "string" && TICKET_ID.test(row.id)) return link(row.id, v || "(untitled)");
    if (typeof v === "number" && c in max) {
      return <><span className={v ? "n" : "n zero"}>{v}</span>{max[c] ? <span className="bar" style={{ width: `${Math.round((v / max[c]!) * 48)}px` }} /> : null}</>;
    }
    return v === null || v === undefined ? "" : String(v);
  };
  return (
    <div className="table-wrap">
      <table className="list report-table">
        <thead><tr>{cols.map((c) => <th key={c} className={c in max ? "num" : ""}>{c.replace(/_/g, " ")}</th>)}</tr></thead>
        <tbody>{rows.map((x, i) => <tr key={i}>{cols.map((c) => <td key={c} className={c in max ? "num" : ""}>{cell(x, c, x[c])}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

// ── Workstreams (tkt ws / journal / record: written by agents, shown here) ──

interface WsHeadline { name: string; n: number; at: string; actor: string; kind: string; title: string }
interface WsEntry extends WsHeadline { entry: Record<string, unknown>; event: string; tickets: string[] }
interface WsProgress { total: number; done: number; not_done: number; by_status: Record<string, number> }
interface WsSummary {
  name: string; title: string; status: string; summary: string; shape: string | null; rev: number | null;
  updated_at: string; updated_by: string; progress: WsProgress; journal: { count: number; last: WsHeadline | null };
  state_bytes: number; conflicts: number; tickets: string[];
}
interface WsConflict { path: string; values: { value: unknown; by: string; at: string; event: string }[] }
interface WsTicket { id: string; title: string; status: string; severity: string; priority: string; assignee: string; done: boolean; found: boolean }
interface WsView {
  name: string; title: string; status: string; summary: string; shape: { name: string; check: string; display?: Display } | null;
  state: Record<string, unknown>; rev: number | null; created_at: string; created_by: string; updated_at: string; updated_by: string;
  sections: Record<string, { at: string; by: string; event: string }>; conflicts: WsConflict[];
  tickets: WsTicket[]; progress: WsProgress; journal: { count: number; last: WsHeadline[] };
  state_bytes: number; shape_problems: string[]; warnings: string[];
}
interface WsChange { event: string; at: string; actor: string; op: string; patch: Record<string, unknown> | null; add: string[]; remove: string[] }

const WS_RESERVED = new Set(["title", "status", "summary", "shape"]);
const TICKET_IN_TEXT = /(\b\d{8}-[0-9a-f]{4,8}\b)/;
const WsCtx = createContext<{ byTicket: Map<string, string[]>; items: Map<string, Item> }>({ byTicket: new Map(), items: new Map() });

function Progress({ p }: { p: WsProgress }) {
  if (!p.total) return null;
  return (
    <span className="progress-wrap" title={Object.entries(p.by_status).map(([s, n]) => `${s}: ${n}`).join(", ")}>
      <span className="progress"><span style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} /></span>
      {p.done} of {p.total} done
    </span>
  );
}

/** A ticket id in text: a link with the ticket's live status. */
function TicketChip({ id }: { id: string }) {
  const { items } = useContext(WsCtx);
  const done = useContext(DoneCtx);
  const i = items.get(id);
  const status = i?.fields.status ?? "";
  return (
    <a className={`tchip ${done.includes(status) ? "done" : ""}`} href={`#/t/${encodeURIComponent(id)}`} title={i ? `${i.fields.title}` : "Not in the live view"}>
      <span className="id">{id}</span>{i ? <span className="st">{status}</span> : null}
    </a>
  );
}
const DoneCtx = createContext<string[]>([]);

/** A string from a workstream: links clickable, ticket ids as chips. */
function WsText({ text }: { text: string }) {
  const parts = text.split(TICKET_IN_TEXT);
  return <>{parts.map((p, i) => (i % 2 ? <TicketChip key={i} id={p} /> : <Text key={i} text={p} />))}</>;
}

function ticketIdsIn(v: unknown): string[] {
  return [...new Set(JSON.stringify(v ?? null).match(/\b\d{8}-[0-9a-f]{4,8}\b/g) ?? [])];
}

/** "3 of 5 done" for an object that lists tickets. */
function ObjProgress({ v }: { v: unknown }) {
  const { items } = useContext(WsCtx);
  const done = useContext(DoneCtx);
  const ids = ticketIdsIn(v).filter((id) => items.has(id));
  if (ids.length < 2) return null;
  const n = ids.filter((id) => done.includes(items.get(id)!.fields.status ?? "")).length;
  return <span className="pill" title="Tickets listed here">{n} of {ids.length} done</span>;
}


/** Any JSON, rendered by its form: objects as labelled rows, arrays of like objects as tables, other arrays as lists. */
function JsonView({ v, path, conflicts }: { v: unknown; path: string; conflicts: Map<string, WsConflict> }) {
  const mark = (p: string) => {
    const c = conflicts.get(p);
    return c ? <span className="badge conflict" title={`Changed concurrently: ${c.values.map((x) => `${scalarText(x.value)} (${x.by}, ${when(x.at)})`).join("; ")}. One more write resolves it.`}>conflict</span> : null;
  };
  if (Array.isArray(v)) {
    if (!v.length) return <span className="empty">none</span>;
    const objs = v.every(isPlain);
    const cols = objs ? [...new Set(v.flatMap((x) => Object.keys(x as object)))] : [];
    if (objs && cols.length <= 8 && v.every((x) => Object.values(x as object).every((y) => !isPlain(y)))) {
      return (
        <div className="table-wrap">
          <table className="list ws-table">
            <thead><tr>{cols.map((c) => <th key={c}>{c.replace(/_/g, " ")}</th>)}</tr></thead>
            <tbody>{v.map((x, i) => <tr key={i}>{cols.map((c) => <td key={c}>{(x as any)[c] === undefined ? "" : <JsonView v={(x as any)[c]} path={`${path}[${i}].${c}`} conflicts={conflicts} />}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
    const short = v.every((x) => !isPlain(x) && !Array.isArray(x) && scalarText(x).length <= 40) && v.length <= 6 && v.map(scalarText).join("").length <= 120;
    if (short) return <span className="ws-inline">{v.map((x, i) => <Fragment key={i}>{i ? <span className="sep"> · </span> : null}<JsonView v={x} path={`${path}[${i}]`} conflicts={conflicts} /></Fragment>)}</span>;
    return <ul className="ws-list">{v.map((x, i) => <li key={i}><JsonView v={x} path={`${path}[${i}]`} conflicts={conflicts} /></li>)}</ul>;
  }
  if (isPlain(v)) {
    const entries = Object.entries(v);
    if (!entries.length) return <span className="empty">empty</span>;
    return (
      <div className="kv">
        {entries.map(([k, x]) => {
          const p = path ? `${path}.${k}` : k;
          return (
            <Fragment key={k}>
              <div className="k">{k.replace(/_/g, " ")} {isPlain(x) ? <ObjProgress v={x} /> : null}</div>
              <div className="v"><JsonView v={x} path={p} conflicts={conflicts} /> {mark(p)}</div>
            </Fragment>
          );
        })}
      </div>
    );
  }
  if (typeof v === "string") return <span className="ws-str"><WsText text={v} /></span>;
  return <span className="ws-val">{JSON.stringify(v)}</span>;
}

// ── Workstream renderings ──
//
// Dashboard, Tables and Outline draw the state by what each part seems to be (web/ws-render.ts:
// status words, test results, sets of like objects, the role of a section), and by the shape's
// display hints wherever it gives them. Generic draws every object as labelled rows, no guessing.

type WsViewKind = "a" | "b" | "c" | "d";
const WS_VIEWS: [WsViewKind, string, string][] = [
  ["d", "Dashboard", "Summary tiles, then a main and a side column by what each section is; follows the shape's display hints"],
  ["b", "Tables", "Sets of like objects as tables; statuses and test results coloured"],
  ["c", "Outline", "One line per item: status, headline, details beneath; phases as steps"],
  ["a", "Generic", "Every object as labelled rows, no guessing"],
];

/** The display hints of the workstream's shape (none on the list page, or in Generic). */
const HintsCtx = createContext<Display>({});

/** The tone of a status word on this page: the shape's own words, then the config's done statuses, then the built-in vocabulary. */
function useTone(): (v: unknown) => Tone | null {
  const done = useContext(DoneCtx);
  const { statuses } = useContext(HintsCtx);
  return useCallback((v: unknown) => toneOf(v, done, statuses), [done, statuses]);
}

function PassFailBadge({ r }: { r: PassFail }) {
  const bad = r.failed > 0;
  return (
    <span className={`pf ${bad ? "bad" : "ok"}`} title={bad ? `${r.failed} failing` : "All passing"}>
      {r.passed !== null ? <span>✓ {r.passed}</span> : null}<span>✗ {r.failed}</span>
    </span>
  );
}

// Text: ticket ids as live chips, links, `code`, paths and commit hashes in monospace.
const RICH = /(\b\d{8}-[0-9a-f]{4,8}\b)|(https?:\/\/[^\s)]+)|(`[^`]+`)|((?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.<>-]*[\w>/]|\b[\w-]+\.(?:tsx?|jsx?|md|json|go|py|sql|ya?ml|css|html|sh|toml)\b)|(\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}\b)/g;
function RichText({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(RICH)) {
    const at = m.index!;
    if (at > last) out.push(text.slice(last, at));
    const [s, id, url, tick, path, hash] = m;
    if (id) out.push(<TicketChip key={at} id={id} />);
    else if (url) out.push(<a key={at} href={url} target="_blank" rel="noopener noreferrer">{url}</a>);
    else if (tick) out.push(<code key={at}>{tick.slice(1, -1)}</code>);
    else if (path && !/^[\d/.]+$/.test(path)) out.push(<code key={at} className="path">{path}</code>);
    else if (hash) out.push(<code key={at} className="hash">{hash}</code>);
    else out.push(s);
    last = at + s.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

function StatusPill({ v }: { v: string }) {
  const tone = useTone()(v);
  return <span className={`pill tone ${tone ?? ""}`}>{tone ? `${TONE_MARK[tone]} ` : ""}{v}</span>;
}

function KindChip({ kind }: { kind: string }) {
  const { kinds } = useContext(HintsCtx);
  return <span className={`chip kind k${kindHue(kind, kinds)}`}>{kind}</span>;
}

/** One value, with its meaning drawn: status pills, test results, coverage, booleans, rich text. */
function Val({ v, k = "", testy = false, nested, nobadge = false }: { v: unknown; k?: string; testy?: boolean; nested: (v: unknown, k: string) => ReactNode; nobadge?: boolean }) {
  const tone = useTone();
  if (v === null || v === undefined) return <span className="empty">—</span>;
  if (typeof v === "boolean") return <span className={`bool ${v ? "yes" : "no"}`}>{v ? "✓ yes" : "✗ no"}</span>;
  if (typeof v === "number") {
    const t = /^(failed|fail|failing|failures|errors)$/i.test(k) ? (v ? "bad" : "ok") : /^(passed|pass|passing)$/i.test(k) ? "ok" : "";
    return <span className={`num ${t}`}>{v}</span>;
  }
  if (typeof v === "string") {
    if ((isStatusKey(k) && v.length <= 24) || tone(v)) return <StatusPill v={v} />;
    const pf = nobadge ? null : passFailOf(v, testy || /test|suite|result|last|run/i.test(k));
    const cov = /cover/i.test(`${k} ${v}`) ? /(\d+(?:\.\d+)?)\s*%/.exec(v) : null;
    return (
      <span className="ws-str">
        {pf ? <><PassFailBadge r={pf} /> </> : null}
        {cov ? <><span className="meter" title={`${cov[1]}%`}><span style={{ width: `${Math.min(100, +cov[1]!)}%` }} /></span> </> : null}
        <RichText text={v} />
      </span>
    );
  }
  if (Array.isArray(v) && v.every(short)) {
    if (!v.length) return <span className="empty">none</span>;
    if (v.length <= 6 && v.map(scalarText).join("").length <= 120) {
      return <span className="ws-inline">{v.map((x, i) => <Fragment key={i}>{i ? <span className="sep"> · </span> : null}<Val v={x} k={k} testy={testy} nested={nested} /></Fragment>)}</span>;
    }
  }
  return <>{nested(v, k)}</>;
}

/** In a section's heading: how many of its items are done (by their status), else how many of its tickets. */
function SectionProgress({ v, hint }: { v: unknown; hint?: SectionHint }) {
  const { items } = useContext(WsCtx);
  const done = useContext(DoneCtx);
  const tone = useTone();
  const tones = phaseTones(v, tone, hint);
  if (tones.length > 1) {
    const n = tones.filter((t) => t === "ok").length, live = tones.filter((t) => t !== "off").length;
    return <span className={`pill tone ${n === live ? "ok" : ""}`}>{n} of {live} done</span>;
  }
  const ids = ticketIdsIn(v).filter((id) => items.has(id));
  if (ids.length < 2) return null;
  const n = ids.filter((id) => done.includes(items.get(id)!.fields.status ?? "")).length;
  return <span className="pill" title="Tickets listed here">{n} of {ids.length} tickets done</span>;
}

// ── Tables ──

function TableBody({ v, k = "", testy = false, hint }: { v: unknown; k?: string; testy?: boolean; hint?: SectionHint }) {
  const nested = (x: unknown, kk: string) => <TableBody v={x} k={kk} testy={testy} />;
  const tone = useTone();
  const c = collectionOf(v, hint, tone);
  if (c) {
    const cols = c.title ? [c.title, ...c.cols.filter((x) => x !== c.title)] : c.cols;
    return (
      <div className="table-wrap">
        <table className="ws-grid">
          <thead><tr>{c.keyed ? <th /> : null}{cols.map((col) => <th key={col}>{label(col)}</th>)}</tr></thead>
          <tbody>{c.items.map(({ key, obj }) => {
            const t = c.status ? tone(obj[c.status]) : null;
            const pf = passFailOf(obj, testy);
            return (
              <tr key={key} className={`tone-row ${t ?? ""} ${pf ? (pf.failed ? "bad" : "ok") : ""}`}>
                {c.keyed ? <td className="rowkey">{key}</td> : null}
                {cols.map((col) => (
                  <td key={col} className={col === c.title ? "title-cell" : ""}>
                    {obj[col] === undefined ? "" : <Val v={obj[col]} k={col} testy={testy} nested={nested} />}
                  </td>
                ))}
              </tr>
            );
          })}</tbody>
        </table>
      </div>
    );
  }
  if (isPlain(v)) {
    if (Object.values(v).length && Object.values(v).every((x) => tone(x))) {
      return <span className="ws-inline">{Object.entries(v).map(([kk, x], i) => <Fragment key={kk}>{i ? <span className="sep"> · </span> : null}<span className="rowkey">{kk}</span> <StatusPill v={x as string} /></Fragment>)}</span>;
    }
    const pf = passFailOf(v, testy);
    return (
      <div className="kv">
        {pf ? <><div className="k">result</div><div className="v"><PassFailBadge r={pf} /></div></> : null}
        {Object.entries(v).map(([kk, x]) => (
          <Fragment key={kk}>
            <div className="k">{label(kk)}</div>
            <div className="v"><Val v={x} k={kk} testy={testy || /test|suite/i.test(kk)} nested={nested} /></div>
          </Fragment>
        ))}
      </div>
    );
  }
  if (Array.isArray(v)) return <ul className="ws-list">{v.map((x, i) => <li key={i}><Val v={x} k={k} testy={testy} nested={nested} /></li>)}</ul>;
  return <Val v={v} k={k} testy={testy} nested={nested} />;
}

// ── Outline ──

function OutlineBody({ v, k = "", role = "other", hint, steps: stepsHint }: { v: unknown; k?: string; role?: Role; hint?: SectionHint; steps?: boolean }) {
  const testy = role === "tests";
  const nested = (x: unknown, kk: string) => <OutlineBody v={x} k={kk} role={roleOf(kk, x) === "other" ? role : roleOf(kk, x)} />;
  const tone = useTone();
  const c = collectionOf(v, hint, tone);
  if (c) {
    const steps = stepsHint ?? (!!c.status && role !== "decisions");
    return (
      <ul className={`ws-outline ${steps ? "steps" : ""}`}>
        {c.items.map(({ key, obj }) => {
          const t = c.status ? tone(obj[c.status]) : null;
          const pf = passFailOf(obj, testy) ?? (testy ? Object.values(obj).map((x) => passFailOf(x, true)).find(Boolean) ?? null : null);
          const head = c.title && typeof obj[c.title] === "string" ? (obj[c.title] as string) : null;
          const rest = Object.entries(obj).filter(([kk]) => kk !== c.title && kk !== c.status);
          const meta = rest.filter(([kk, x]) => short(x) && !(typeof x === "string" && x.length > 40) && !/^(why|because|reason|notes?)$/i.test(kk) || (Array.isArray(x) && x.every(short)));
          const long = rest.filter((r) => !meta.includes(r));
          return (
            <li key={key} className={`${t ?? ""} ${pf ? (pf.failed ? "bad" : "ok") : ""}`}>
              {steps ? <span className={`dot ${t ?? "todo"}`} title={String(obj[c.status!] ?? "")}>{TONE_MARK[t ?? "todo"]}</span> : null}
              <div className="item">
                <div className="line">
                  {c.keyed ? <span className="rowkey">{key}</span> : null}
                  {head ? <span className="head"><RichText text={head} /></span> : null}
                  {c.status && obj[c.status] !== undefined ? <StatusPill v={String(obj[c.status])} /> : null}
                  {pf ? <PassFailBadge r={pf} /> : null}
                  {meta.map(([kk, x]) => (
                    <span key={kk} className="meta">
                      {/^after$/i.test(kk) ? "after " : /^tickets?$/i.test(kk) ? "" : <span className="mk">{label(kk)} </span>}
                      <Val v={x} k={kk} testy={testy} nested={nested} nobadge={!!pf} />
                    </span>
                  ))}
                </div>
                {long.map(([kk, x]) => (
                  <div key={kk} className="sub"><span className="mk">{label(kk)}</span> <Val v={x} k={kk} testy={testy} nested={nested} nobadge={!!pf} /></div>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    );
  }
  if (Array.isArray(v) && v.every((x) => !isPlain(x) && !Array.isArray(x))) {
    if (role === "docs") return <div className="ws-docs">{v.map((x, i) => <span key={i} className="doc"><RichText text={scalarText(x)} /></span>)}</div>;
    const cls = role === "next" ? "b-next" : role === "risks" ? "b-risk" : role === "questions" ? "b-ask" : "";
    return <ul className={`ws-bullets ${cls}`}>{v.map((x, i) => <li key={i}><Val v={x} k={k} testy={testy} nested={nested} /></li>)}</ul>;
  }
  if (isPlain(v)) return <TableBody v={v} k={k} testy={testy} />;
  if (Array.isArray(v)) return <ul className="ws-bullets">{v.map((x, i) => <li key={i}>{nested(x, k)}</li>)}</ul>;
  return <Val v={v} k={k} testy={testy} nested={nested} />;
}

// ── Dashboard ──

/** One section of the dashboard, drawn as the shape's hint says, else as its role suggests. */
function HintedBody({ k, x, hint = {}, conflicts }: { k: string; x: unknown; hint?: SectionHint; conflicts: Map<string, WsConflict> }) {
  const role = roleOf(k, x, hint);
  switch (hint.view) {
    case "table": return <TableBody v={x} k={k} testy={role === "tests"} hint={hint} />;
    case "fields": return <JsonView v={x} path={k} conflicts={conflicts} />;
    case "text": return typeof x === "string" ? <p className="ws-text"><RichText text={x} /></p> : <JsonView v={x} path={k} conflicts={conflicts} />;
    case "steps": return <OutlineBody v={x} k={k} role="phases" hint={hint} steps />;
    case "list": return <OutlineBody v={x} k={k} role={role === "phases" ? "other" : role} hint={hint} steps={false} />;
    case "checklist": return <OutlineBody v={x} k={k} role="next" hint={hint} />;
    case "links": return <OutlineBody v={x} k={k} role="docs" hint={hint} />;
    case "bullets": return <OutlineBody v={x} k={k} role={role === "risks" || role === "questions" ? role : "other"} hint={hint} />;
    default: return <OutlineBody v={x} k={k} role={role} hint={hint} />;
  }
}

function WsDashboard({ v, sections, section, tickets, conflicts }: {
  v: WsView; sections: [string, unknown][]; section: (k: string, x: unknown, body: ReactNode) => ReactNode; tickets: ReactNode; conflicts: Map<string, WsConflict>;
}) {
  const tone = useTone();
  const display = useContext(HintsCtx);
  const hintOf = (k: string) => display.sections?.[k];
  const roles = sections.map(([k, x]) => [k, x, roleOf(k, x, hintOf(k))] as const);
  const phases = roles.find(([, , r]) => r === "phases");
  const tones = phases ? phaseTones(phases[1], tone, hintOf(phases[0])) : [];
  const tests = roles.filter(([, , r]) => r === "tests").map(([, x]) => failingIn(x)).reduce((a, b) => ({ failing: a.failing + b.failing, suites: a.suites + b.suites }), { failing: 0, suites: 0 });
  const next = roles.find(([, , r]) => r === "next");
  const goal = roles.find(([k, x, r]) => r === "goal" && !hintOf(k)?.view && typeof x === "string");
  const risks = roles.filter(([, , r]) => r === "risks").reduce((n, [, x]) => n + (Array.isArray(x) ? x.length : isPlain(x) ? Object.keys(x).length : x ? 1 : 0), 0);
  const rest = roles.filter(([k]) => k !== goal?.[0]);
  const body = ([k, x]: readonly [string, unknown, Role]) => section(k, x, <HintedBody k={k} x={x} hint={hintOf(k)} conflicts={conflicts} />);
  return (
    <>
      <div className="tiles">
        <div className="tile"><div className="tl">Status</div><div className="tv">{v.status ? <StatusPill v={v.status} /> : "—"}</div></div>
        {tones.length ? (
          <div className="tile wide2">
            <div className="tl">{label(phases![0])}</div>
            <div className="seg">{tones.map((t, i) => <span key={i} className={t ?? "todo"} />)}</div>
            <div className="tv small">{tones.filter((t) => t === "ok").length} of {tones.length} done{tones.some((t) => t === "bad") ? <b className="bad-ink"> · {tones.filter((t) => t === "bad").length} blocked</b> : null}</div>
          </div>
        ) : null}
        {v.progress.total ? <div className="tile"><div className="tl">Tickets</div><div className="tv"><Progress p={v.progress} /></div></div> : null}
        {tests.suites ? (
          <div className={`tile ${tests.failing ? "bad" : "ok"}`}><div className="tl">Tests</div><div className="tv">{tests.failing ? `✗ ${tests.failing} failing` : "✓ all passing"}</div><div className="tv small">{tests.suites} result{tests.suites === 1 ? "" : "s"} recorded</div></div>
        ) : null}
        {risks ? <div className="tile bad"><div className="tl">Blockers / risks</div><div className="tv">⚠ {risks}</div></div> : null}
        {next && Array.isArray(next[1]) && next[1].length ? (
          <div className="tile wide3"><div className="tl">Next</div><div className="tv small"><RichText text={scalarText(next[1][0])} />{next[1].length > 1 ? <span className="hint"> (+{next[1].length - 1} more)</span> : null}</div></div>
        ) : null}
      </div>
      {goal ? <p className="ws-goal"><span className="mk">{label(goal[0])}</span> <RichText text={goal[1] as string} /></p> : null}
      <div className="ws-cols">
        <div className="ws-main">{tickets}{rest.filter(([k, , r]) => placeOf(r, hintOf(k)) === "main").map(body)}</div>
        <div className="ws-side">{rest.filter(([k, , r]) => placeOf(r, hintOf(k)) === "side").map(body)}</div>
      </div>
    </>
  );
}

/** Every workstream: what it is, where it stands, its tickets' progress, its latest journal entry. */
function WorkstreamList({ scope, tick }: { scope: Scope; tick: number }) {
  const [list, setList] = useState<WsSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view] = useStored<WsViewKind>("wsView", "d");
  const load = useCallback(() => call<WsSummary[]>("GET", `api/ws?all=1&scope=${scope}`).then((x) => { setList(x); setError(null); }).catch((e) => setError(explain(e))), [scope]);
  const reload = useCoalesced(load, 300);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (tick) reload(); }, [tick, reload]);
  if (error) return <p className="error">{error}</p>;
  if (!list) return <p className="hint">Loading…</p>;
  const hidden = (w: WsSummary) => ["done", "dropped"].includes(w.status.toLowerCase());
  const active = list.filter((w) => !hidden(w)), done = list.filter(hidden);
  const card = (w: WsSummary) => (
    <a key={w.name} className="card ws-card" href={`#/ws/${encodeURIComponent(w.name)}`}>
      <div className="ws-card-head"><span className="id">{w.name}</span>{w.status ? (view === "a" ? <span className="pill">{w.status}</span> : <StatusPill v={w.status} />) : null}{w.conflicts ? <span className="badge conflict">{w.conflicts} conflicted</span> : null}</div>
      <div className="card-title">{w.title || (w.rev === null ? "(journal only)" : "(untitled)")}</div>
      {w.summary ? <div className="ws-summary">{w.summary}</div> : null}
      <div className="card-meta"><Progress p={w.progress} /></div>
      {w.journal.last ? <div className="hint">#{w.journal.last.n} {view !== "a" && w.journal.last.kind ? <KindChip kind={w.journal.last.kind} /> : null} {w.journal.last.title}</div> : null}
      <div className="hint">{w.journal.count} journal {w.journal.count === 1 ? "entry" : "entries"} · {when(w.updated_at)} by {w.updated_by}</div>
    </a>
  );
  return (
    <div className="page wide">
      <h1>Workstreams</h1>
      {!list.length ? (
        <p className="empty">No workstreams yet. Agents start one with <code>tkt record NAME --stdin</code>: a summary of a larger story, its tickets and its journal, committed with the code.</p>
      ) : null}
      <div className="ws-cards">{active.map(card)}</div>
      {done.length ? <details className="ws-done"><summary>Done or dropped ({done.length})</summary><div className="ws-cards">{done.map(card)}</div></details> : null}
    </div>
  );
}

/** One workstream: its state rendered whatever its shape, its tickets, its history and its journal. */
function WorkstreamPage({ name, entry, scope, tick }: { name: string; entry?: number; scope: Scope; tick: number }) {
  const [v, setV] = useState<WsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seen, setSeen] = useStored<Record<string, string>>("wsSeen", {});
  const [prev] = useState(() => seen[name] ?? ""); // the last visit before this one
  const [view, setView] = useStored<WsViewKind>("wsView", "d");
  const load = useCallback(() => call<WsView>("GET", `api/ws/${encodeURIComponent(name)}?scope=${scope}`).then((x) => { setV(x); setError(null); }).catch((e) => setError(explain(e))), [name, scope]);
  const reload = useCoalesced(load, 300);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (tick) reload(); }, [tick, reload]);
  useEffect(() => { if (v?.updated_at) setSeen({ ...seen, [name]: v.updated_at > (seen[name] ?? "") ? v.updated_at : seen[name]! }); }, [v?.updated_at]); // eslint-disable-line

  if (error) return <div className="page"><div className="crumbs"><a href="#/ws">Workstreams</a> / {name}</div><p className="error">{error}</p></div>;
  if (!v) return <p className="hint">Loading…</p>;
  const conflicts = new Map(v.conflicts.map((c) => [c.path, c]));
  const display: Display = view === "a" ? {} : v.shape?.display ?? {};
  const hintOf = (k: string) => display.sections?.[k];
  const sections = orderSections(Object.entries(v.state).filter(([k]) => !WS_RESERVED.has(k)), display);
  const changed = prev ? sections.filter(([k]) => (v.sections[k]?.at ?? "") > prev).map(([k]) => k) : [];
  const section = (k: string, x: unknown, body: ReactNode) => (
    <section key={k} className={`ws-sec ${changed.includes(k) ? "changed" : ""} ${view !== "a" ? `role-${roleOf(k, x, hintOf(k))}` : ""}`}>
      <h2><span className="ws-k">{k.replace(/_/g, " ")}</span> {view === "a" ? (isPlain(x) ? <ObjProgress v={x} /> : null) : <SectionProgress v={x} hint={hintOf(k)} />} {conflicts.has(k) ? <span className="badge conflict">conflict</span> : null}
        {v.sections[k] ? <span className="hint ws-when">{changed.includes(k) ? "changed " : ""}{when(v.sections[k]!.at)} by {v.sections[k]!.by}</span> : null}
      </h2>
      {body}
    </section>
  );
  const tickets = <WsTickets v={v} view={view} />;
  return (
    <HintsCtx.Provider value={display}>
    <div className={`page ${view === "d" ? "wide" : ""}`}>
      <div className="crumbs">
        <a href="#/ws">Workstreams</a> / <span className="id">{v.name}</span>
        {v.rev !== null ? <span className="rev" title="Pass it as if_rev when you rewrite something you read">rev {v.rev}</span> : null}
        {v.shape ? <span className="pill" title="This workstream follows a shape: tkt ws --shape NAME">shape {v.shape.name} ({v.shape.check})</span> : null}
        <span className="scope ws-views" role="group" aria-label="Rendering">
          {WS_VIEWS.map(([id, name, why]) => <button key={id} className={view === id ? "on" : ""} title={why} onClick={() => setView(id)}>{name}</button>)}
        </span>
      </div>
      <h1>{v.title || (v.rev === null ? `${v.name} (journal only)` : v.name)} {v.status ? (view === "a" ? <span className="pill">{v.status}</span> : <StatusPill v={v.status} />) : null}</h1>
      {v.summary ? <p className="ws-lead"><WsText text={v.summary} /></p> : null}
      <p className="hint">
        {v.updated_at ? <>Updated {when(v.updated_at)} by {v.updated_by}</> : null}
        {v.created_at ? <> · started {when(v.created_at)} by {v.created_by}</> : null}
        {prev && changed.length ? <> · <b className="ws-changed-note">{changed.length} section(s) changed since your last visit ({when(prev)})</b></> : null}
      </p>
      {v.conflicts.length ? <div className="notice error">Changed concurrently: {v.conflicts.map((c) => c.path).join(", ")}. The latest value is shown; the next write of each resolves it.</div> : null}
      {v.shape_problems.length ? <div className="notice">Shape {v.shape?.name}: {v.shape_problems.join("; ")}</div> : null}
      {v.warnings.map((w, i) => <div key={i} className="notice">{w}</div>)}

      {view !== "d" ? tickets : null}
      {view === "a" ? sections.map(([k, x]) => section(k, x, <JsonView v={x} path={k} conflicts={conflicts} />))
        : view === "b" ? sections.map(([k, x]) => section(k, x, <TableBody v={x} k={k} testy={roleOf(k, x, hintOf(k)) === "tests"} hint={hintOf(k)} />))
        : view === "c" ? sections.map(([k, x]) => section(k, x, <OutlineBody v={x} k={k} role={roleOf(k, x, hintOf(k))} hint={hintOf(k)} />))
        : <WsDashboard v={v} sections={sections} section={section} tickets={tickets} conflicts={conflicts} />}

      <WsHistory name={v.name} scope={scope} rev={v.rev} />
      <Journal name={v.name} scope={scope} tick={tick} open={entry} count={v.journal.count} view={view} />
      <p className="hint">Agents change this with <code>tkt record {v.name}</code>; read it with <code>tkt ws {v.name}</code> and <code>tkt journal {v.name}</code>.</p>
    </div>
    </HintsCtx.Provider>
  );
}

function WsTickets({ v, view }: { v: WsView; view: WsViewKind }) {
  return (
      v.tickets.length ? (
        <>
          <h2>Tickets <Progress p={v.progress} /></h2>
          <table className="list">
            <tbody>{v.tickets.map((x) => (
              <tr key={x.id} className={x.done ? "done-row" : ""}>
                <td><a className="id" href={`#/t/${encodeURIComponent(x.id)}`}>{x.id}</a></td>
                <td><a href={`#/t/${encodeURIComponent(x.id)}`}>{x.found ? x.title || "(untitled)" : "(not in the live view)"}</a></td>
                <td>{view === "a" ? <span className="pill">{x.status}</span> : <StatusPill v={x.status} />}</td><td>{x.severity}</td><td>{x.priority}</td><td>{x.assignee}</td>
              </tr>
            ))}</tbody>
          </table>
        </>
      ) : null
  );
}

function WsHistory({ name, scope, rev }: { name: string; scope: Scope; rev: number | null }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState<WsChange[] | null>(null);
  useEffect(() => { if (open) call<WsChange[]>("GET", `api/ws/${encodeURIComponent(name)}?log=1&scope=${scope}`).then(setLog).catch(() => setLog([])); }, [open, name, scope, rev]);
  if (rev === null) return null;
  return (
    <details className="ws-history" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>History of the state</summary>
      {!log ? <p className="hint">Loading…</p> : (
        <ol className="events">{[...log].reverse().map((c) => (
          <li key={c.event} className="event">
            <div className="head"><span className="who">{c.actor}</span> <span className="op">{c.op}</span> <span className="when">{when(c.at)}</span></div>
            {c.patch ? <pre className="ws-patch">{JSON.stringify(c.patch, null, 2)}</pre> : null}
            {c.add.length || c.remove.length ? <ul className="changes">{c.add.map((x) => <li key={`a${x}`}>+ ticket <TicketChip id={x} /></li>)}{c.remove.map((x) => <li key={`r${x}`}>− ticket <TicketChip id={x} /></li>)}</ul> : null}
          </li>
        ))}</ol>
      )}
    </details>
  );
}

/** The journal: newest first, headlines that open into the whole entry; filtered by kind, words and dates. */
function Journal({ name, scope, tick, open, count, view }: { name: string; scope: Scope; tick: number; open?: number; count: number; view: WsViewKind }) {
  const [heads, setHeads] = useState<(WsHeadline & { entry?: Record<string, unknown>; event?: string })[] | null>(null);
  const { kinds: kindColors } = useContext(HintsCtx);
  const [kinds, setKinds] = useState<{ kind: string; count: number }[]>([]);
  const [f, setF] = useState({ kind: "", grep: "", since: "", until: "" });
  const [full, setFull] = useState<Record<number, WsEntry[]>>({});
  const [shown, setShown] = useState<Set<number>>(() => new Set(open ? [open] : []));
  // The new views show results and a preview line under each headline, so they read whole entries.
  const q = new URLSearchParams({ scope, last: "500", ...(view !== "a" ? { full: "1" } : {}), ...Object.fromEntries(Object.entries(f).filter(([, x]) => x.trim())) }).toString();
  const load = useCallback(async () => {
    const [h, k] = await Promise.all([
      call<WsHeadline[]>("GET", `api/ws/${encodeURIComponent(name)}/journal?${q}`),
      call<{ kind: string; count: number }[]>("GET", `api/ws/${encodeURIComponent(name)}/journal?kinds=1&scope=${scope}`),
    ]);
    setHeads(h); setKinds(k);
  }, [name, q, scope]);
  const reload = useCoalesced(load, 300);
  useEffect(() => { load().catch(() => setHeads([])); }, [load]);
  useEffect(() => { if (tick) reload(); }, [tick, reload]);
  const fetchFull = useCallback((n: number) => {
    call<WsEntry[]>("GET", `api/ws/${encodeURIComponent(name)}/journal?n=${n}&scope=${scope}`).then((x) => setFull((m) => ({ ...m, [n]: x }))).catch(() => {});
  }, [name, scope]);
  useEffect(() => { if (view === "a") for (const n of shown) if (!full[n]) fetchFull(n); }, [shown, view]); // eslint-disable-line
  useEffect(() => { if (open && heads) document.getElementById(`entry-${open}`)?.scrollIntoView({ block: "center" }); }, [open, heads]);
  const toggle = (n: number) => setShown((s) => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  if (!count && !heads?.length) return null;
  const filtered = Object.values(f).some((x) => x.trim());
  return (
    <section className="ws-journal">
      <h2>Journal <span className="count">{count} {count === 1 ? "entry" : "entries"}</span></h2>
      <div className="filters">
        <input type="search" placeholder="Words in entries" aria-label="Words in entries" value={f.grep} onChange={(e) => setF({ ...f, grep: e.target.value })} />
        {view === "c" || view === "d" ? (
          <span className="kind-filter" role="group" aria-label="Kind">
            {kinds.filter((k) => k.kind).map((k) => (
              <button key={k.kind} className={`chip kind k${kindHue(k.kind, kindColors)} ${f.kind === k.kind ? "on" : f.kind ? "dim" : ""}`} aria-pressed={f.kind === k.kind}
                onClick={() => setF({ ...f, kind: f.kind === k.kind ? "" : k.kind })}>{k.kind} {k.count}</button>
            ))}
          </span>
        ) : (
          <select aria-label="Kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            <option value="">Any kind</option>
            {kinds.filter((k) => k.kind).map((k) => <option key={k.kind} value={k.kind}>{k.kind} ({k.count})</option>)}
          </select>
        )}
        <label className="param">from <input type="date" value={f.since} onChange={(e) => setF({ ...f, since: e.target.value })} /></label>
        <label className="param">to <input type="date" value={f.until} onChange={(e) => setF({ ...f, until: e.target.value })} /></label>
        {filtered ? <button onClick={() => setF({ kind: "", grep: "", since: "", until: "" })}>Clear</button> : null}
      </div>
      {!heads ? <p className="hint">Loading…</p> : !heads.length ? <p className="empty">No entry matches.</p> : (
        <ol className={`ws-entries ${view === "c" || view === "d" ? "timeline" : ""}`}>{[...heads].reverse().map((h, i, all) => {
          const bodies = view === "a" ? (full[h.n] ?? []).filter((e) => e.at === h.at).map((e) => ({ entry: e.entry, event: e.event })) : h.entry ? [{ entry: h.entry, event: h.event ?? "" }] : [];
          const pf = h.entry && view !== "a" ? passFailOf(h.entry, /test|check|run/i.test(h.kind)) : null;
          const preview = h.entry && (view === "c" || view === "d") ? previewOf(h.entry) : "";
          const day = new Date(h.at).toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
          const newDay = (view === "c" || view === "d") && (i === 0 || new Date(all[i - 1]!.at).toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" }) !== day);
          return (
            <Fragment key={`${h.n}-${h.at}`}>
              {newDay ? <li className="day">{day}</li> : null}
              <li id={`entry-${h.n}`} className={`${shown.has(h.n) ? "open" : ""} ${view !== "a" && h.kind ? `k${kindHue(h.kind, kindColors)}` : ""} ${pf ? (pf.failed ? "bad" : "ok") : ""}`}>
                <button className="ws-entry-head" onClick={() => toggle(h.n)} aria-expanded={shown.has(h.n)}>
                  <span className="n">#{h.n}</span> {h.kind ? (view === "a" ? <span className="chip">{h.kind}</span> : <KindChip kind={h.kind} />) : null} <span className="t">{h.title}{preview ? <span className="preview">{preview}</span> : null}</span>
                  {pf ? <PassFailBadge r={pf} /> : null}
                  <span className="hint">{view === "c" || view === "d" ? new Date(h.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : when(h.at)} · {h.actor}</span>
                </button>
                {shown.has(h.n) ? bodies.map((e) => {
                  const rest = Object.fromEntries(Object.entries(e.entry).filter(([k]) => k !== "title" && k !== "kind"));
                  return (
                    <div key={e.event} className="ws-entry-body">
                      {view === "a" ? <JsonView v={rest} path="" conflicts={new Map()} /> : view === "b" ? <TableBody v={rest} testy={!!pf} /> : <OutlineBody v={rest} role={pf ? "tests" : "other"} />}
                    </div>
                  );
                }) : null}
              </li>
            </Fragment>
          );
        })}</ol>
      )}
    </section>
  );
}

/** On a ticket's page: the workstreams it belongs to, and the journal entries that mention it. */
function InWorkstreams({ id, scope }: { id: string; scope: Scope }) {
  const names = useContext(WsCtx).byTicket.get(id) ?? [];
  const [mentions, setMentions] = useState<WsHeadline[]>([]);
  useEffect(() => { call<WsHeadline[]>("GET", `api/journal?grep=${encodeURIComponent(id)}&last=20&scope=${scope}`).then(setMentions).catch(() => setMentions([])); }, [id, scope]);
  if (!names.length && !mentions.length) return null;
  return (
    <div className="in-ws">
      {names.length ? <div>In workstream{names.length > 1 ? "s" : ""}: {names.map((n, i) => <Fragment key={n}>{i ? ", " : ""}<a href={`#/ws/${encodeURIComponent(n)}`}><b>{n}</b></a></Fragment>)}</div> : null}
      {mentions.length ? <div>Journal: {mentions.map((m, i) => <Fragment key={`${m.name}${m.n}${m.at}`}>{i ? " · " : ""}<a href={`#/ws/${encodeURIComponent(m.name)}/${m.n}`}>{m.name} #{m.n}</a> {m.title}</Fragment>)}</div> : null}
    </div>
  );
}

// ── Ticket page ─────────────────────────────────────────────────────────────

const FIELD_GRID: [string, string][] = [
  ["status", "statuses"], ["type", "types"], ["severity", "severities"], ["priority", "priorities"],
  ["component", "components"], ["environment", "environments"], ["assignee", "team"],
];

/** Fields with their own control on the ticket page; the rest are listed read-only. */
const SHOWN = new Set(["title", "description", "reporter", "affected_version", ...FIELD_GRID.map(([f]) => f)]);

function TicketPage({ id, scope, meta, bump, onSaved }: {
  id: string; scope: Scope; meta: Meta; bump?: { n: number; actor: string | null }; onSaved: () => void;
}) {
  const [t, setT] = useState<Ticket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);  // null: not editing
  const [desc, setDesc] = useState<string | null>(null);
  const [descBase, setDescBase] = useState("");             // the description the edit started from
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const editing = title !== null || desc !== null;

  const loadSeq = useRef(0); // only the newest response is shown
  const load = useCallback(async () => {
    const n = ++loadSeq.current;
    try {
      const r = await call<Ticket>("GET", `api/tickets/${encodeURIComponent(id)}?scope=${scope}`);
      if (n !== loadSeq.current) return;
      setT(r);
      setError(null);
      setStale(null);
    } catch (e) {
      if (n === loadSeq.current) setError(explain(e));
    }
  }, [id, scope]);
  const reload = useCoalesced(load, 150);

  useEffect(() => { load(); }, [load]);
  const seen = useRef(bump?.n ?? 0);
  useEffect(() => {
    if (!bump || bump.n === seen.current) return;
    seen.current = bump.n;
    if (editing) setStale(`This ticket was just changed${bump.actor ? ` by ${bump.actor}` : ""}.`);
    else reload();
  }, [bump, editing, reload]);

  const save = async (body: Record<string, unknown>, after?: () => void) => {
    if (!t) return;
    setBusy(true);
    try {
      await call("PATCH", `api/tickets/${encodeURIComponent(id)}`, body, t.rev);
      setMsg(null);
      after?.();
    } catch (e) {
      setMsg(explain(e));
    } finally {
      setBusy(false);
      onSaved();
      load();
    }
  };

  const addComment = async () => {
    if (!comment.trim()) return;
    setBusy(true);
    try {
      await call("POST", `api/tickets/${encodeURIComponent(id)}/comments`, { body: comment });
      setComment("");
      setMsg(null);
    } catch (e) {
      setMsg(explain(e));
    } finally {
      setBusy(false);
      onSaved();
      load();
    }
  };

  if (error) return <div className="page"><p className="error">{error}</p><a href="#/">Back to the board</a></div>;
  if (!t) return <div className="loading">Loading…</div>;

  const c = meta.config as unknown as Record<string, string[]>;
  const pending = Object.entries(t.written_by).filter(([, p]) => !p.here);
  const labelsLeft = meta.config.labels.filter((l) => !(t.sets.labels ?? []).includes(l));

  return (
    <div className="page ticket">
      <div className="crumbs"><a href="#/">Board</a> / <span className="id">{t.id}</span> <span className="rev" title="Every change is checked against this">rev {t.rev}</span></div>
      <Pinned id={t.id} />
      <InWorkstreams id={t.id} scope={scope} />
      {stale ? <div className="notice">{stale} Your edit is kept. <button onClick={() => { setTitle(null); setDesc(null); load(); }}>Discard my edit and reload</button></div> : null}
      {msg ? <div className="notice error" role="alert">{msg} <button onClick={() => setMsg(null)}>Dismiss</button></div> : null}

      {title === null ? (
        <h1 className="editable" onClick={() => setTitle(t.fields.title ?? "")} title="Click to edit">{t.fields.title || "(untitled)"}</h1>
      ) : (
        <div className="title-edit">
          <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setTitle(null); if (e.key === "Enter") save({ set: { title } }, () => setTitle(null)); }} />
          <button className="primary" disabled={busy || !title.trim()} onClick={() => save({ set: { title } }, () => setTitle(null))}>Save</button>
          <button onClick={() => setTitle(null)}>Cancel</button>
        </div>
      )}

      {Object.keys(t.conflicts).length ? (
        <section className="conflicts">
          <h2>⚠ Conflicts</h2>
          <p className="hint">These fields were changed differently in histories that met in a merge. Pick the value to keep.</p>
          {Object.entries(t.conflicts).map(([f, alts]) => (
            <div key={f} className="conflict">
              <strong>{f}</strong>
              {alts.map((a) => (
                <div key={a.event} className="alt">
                  <span className="value">{f === "description" ? `${a.value.slice(0, 80)}${a.value.length > 80 ? "…" : ""}` : a.value || "(empty)"}</span>
                  <span className="by">{a.actor}, on {a.branches.join(", ") || "?"}</span>
                  <button disabled={busy} onClick={() => save(f === "description" ? { description: a.value } : { set: { [f]: a.value } })}>Use this value</button>
                </div>
              ))}
            </div>
          ))}
        </section>
      ) : null}

      {pending.length ? (
        <p className="hint">⎇ Not merged into this checkout yet: {pending.map(([f, p]) => `${f} (${p.actor}, on ${p.branches.join(", ") || "?"})`).join("; ")}.</p>
      ) : null}
      {t.warnings.map((w) => <p key={w} className="hint warn">{w}</p>)}

      <div className="grid">
        {FIELD_GRID.map(([f, key]) => {
          const cur = t.fields[f] ?? "";
          const opts = [...new Set([...(c[key] ?? []), ...(cur ? [cur] : [])])];
          return (
            <label key={f}>
              <span>{f}</span>
              <select value={cur} disabled={busy} onChange={(e) => save({ set: { [f]: e.target.value } })}>
                {f === "assignee" || f === "component" || !cur ? <option value="">—</option> : null}
                {opts.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            </label>
          );
        })}
        <TextField label="affected_version" value={t.fields.affected_version ?? ""} disabled={busy} onSave={(v) => save({ set: { affected_version: v } })} />
        <label><span>reporter</span><span className="static">{t.reporter}</span></label>
        {Object.entries(t.fields).filter(([k, v]) => v && !SHOWN.has(k)).map(([k, v]) => (
          <label key={k} title="Change it with: tkt update"><span>{k}</span><span className="static"><Text text={v} /></span></label>
        ))}
        <label><span>created</span><span className="static">{when(t.created_at)}</span></label>
        <label><span>updated</span><span className="static">{when(t.updated_at)}</span></label>
      </div>

      <div className="sets">
        <span className="label">labels</span>
        {(t.sets.labels ?? []).map((l) => (
          <span key={l} className="chip">{l} <button className="x" aria-label={`Remove ${l}`} disabled={busy} onClick={() => save({ remove: { labels: [l] } })}>×</button></span>
        ))}
        {labelsLeft.length ? (
          <select aria-label="Add label" value="" disabled={busy} onChange={(e) => e.target.value && save({ add: { labels: [e.target.value] } })}>
            <option value="">+ label</option>
            {labelsLeft.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        ) : null}
      </div>
      <DependsOn t={t} busy={busy} save={save} />

      <section className="description">
        <h2>Description {desc === null ? <button className="link" onClick={() => { setDescBase(t.fields.description ?? ""); setDesc(t.fields.description ?? ""); }}>Edit</button> : null}</h2>
        {desc === null ? (
          t.fields.description ? <div className="text"><Text text={t.fields.description} /></div> : <p className="empty">No description.</p>
        ) : (
          <>
            <textarea rows={12} autoFocus value={desc} onChange={(e) => setDesc(e.target.value)} />
            {(t.fields.description ?? "") !== descBase ? (
              <div className="notice">
                Someone else changed the description since you started editing. Saving replaces it with yours. Their version:
                <div className="text"><Text text={t.fields.description ?? ""} /></div>
                <div className="row">
                  <button onClick={() => setDesc(null)}>Discard mine, keep theirs</button>
                  <button onClick={() => setDescBase(t.fields.description ?? "")}>I have merged it into mine</button>
                </div>
              </div>
            ) : null}
            <div className="row">
              <button className="primary" disabled={busy} onClick={() => save({ description: desc }, () => setDesc(null))}>Save</button>
              <button onClick={() => setDesc(null)}>Cancel</button>
              <span className="hint">Saved only if nobody changed the ticket since you opened it (rev {t.rev}).</span>
            </div>
          </>
        )}
      </section>

      <section className="timeline">
        <h2>History</h2>
        <Timeline entries={t.timeline} />
        <div className="comment-box">
          <textarea rows={4} placeholder="Add a comment" value={comment} onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addComment(); }} />
          <div className="row">
            <button className="primary" disabled={busy || !comment.trim()} onClick={addComment}>Comment</button>
            <span className="hint">as {meta.actor}. Comments never conflict.</span>
          </div>
        </div>
      </section>
    </div>
  );
}

function TextField({ label, value, disabled, onSave }: { label: string; value: string; disabled: boolean; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <label>
      <span>{label}</span>
      <input value={v} disabled={disabled} onChange={(e) => setV(e.target.value)}
        onBlur={() => v !== value && onSave(v)} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
    </label>
  );
}

function DependsOn({ t, busy, save }: { t: Ticket; busy: boolean; save: (b: Record<string, unknown>) => void }) {
  const [add, setAdd] = useState("");
  const deps = t.sets.depends_on ?? [];
  return (
    <div className="sets">
      <span className="label">depends on</span>
      {deps.map((d) => (
        <span key={d} className="chip"><a href={`#/t/${encodeURIComponent(d)}`}>{d}</a> <button className="x" aria-label={`Remove ${d}`} disabled={busy} onClick={() => save({ remove: { depends_on: [d] } })}>×</button></span>
      ))}
      <input className="small" placeholder="ticket id" value={add} onChange={(e) => setAdd(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && add.trim()) { save({ add: { depends_on: [add.trim()] } }); setAdd(""); } }} />
    </div>
  );
}

function Timeline({ entries }: { entries: Entry[] }) {
  const last: Record<string, string> = {};
  return (
    <ol className="events">
      {entries.map((e) => {
        const changes: ReactNode[] = [];
        for (const [k, v] of Object.entries(e.set)) {
          const before = last[k];
          changes.push(<li key={`s${k}`}><b>{k}</b>{before !== undefined && e.op !== "create" && e.op !== "migrate" ? <> {before || "—"} →</> : ":"} {v || "—"}</li>);
          last[k] = v;
        }
        for (const [k, xs] of Object.entries(e.add)) for (const x of xs) changes.push(<li key={`a${k}${x}`}>+ {k} <span className="chip">{x}</span></li>);
        for (const [k, xs] of Object.entries(e.remove)) for (const x of xs) changes.push(<li key={`r${k}${x}`}>− {k} <span className="chip">{x}</span></li>);
        if (e.body_is) changes.push(<li key="d">{e.op === "create" || e.op === "migrate" ? "wrote" : "rewrote"} the {e.body_is}</li>);
        return (
          <li key={e.event} className={`event op-${e.op} ${e.here ? "" : "elsewhere"}`}>
            <div className="head">
              <span className="who">{e.actor}</span> <span className="op">{e.op}</span> <span className="when">{when(e.at)}</span> <Branches branches={e.branches} here={e.here} />
            </div>
            {changes.length ? <ul className="changes">{changes}</ul> : null}
            {e.body && !e.body_is ? <div className="text"><Text text={e.body} /></div> : null}
          </li>
        );
      })}
    </ol>
  );
}

// ── New ticket ──────────────────────────────────────────────────────────────

function NewTicket({ meta, onCreated }: { meta: Meta; onCreated: (id: string) => void }) {
  const c = meta.config;
  const d = c.defaults;
  const [f, setF] = useState<Record<string, string>>({
    title: "", type: d.type ?? c.types[0] ?? "", severity: d.severity ?? "", priority: d.priority ?? "",
    component: "", environment: d.environment ?? "", assignee: "", affected_version: "",
  });
  const [labels, setLabels] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const select = (k: string, values: string[], blank = false) => (
    <label><span>{k}</span>
      <select value={f[k]} onChange={set(k)}>
        {blank ? <option value="">—</option> : null}
        {values.map((v) => <option key={v} value={v}>{v}</option>)}
      </select>
    </label>
  );

  const submit = async () => {
    setBusy(true);
    try {
      const fields = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== ""));
      const r = await call<{ id: string }>("POST", "api/tickets", { fields, sets: { labels }, description });
      onCreated(r.id);
    } catch (e) {
      setError(explain(e));
      setBusy(false);
    }
  };

  return (
    <div className="page new">
      <h1>New ticket</h1>
      {error ? <div className="notice error" role="alert">{error}</div> : null}
      <label className="wide"><span>title *</span><input autoFocus value={f.title} onChange={set("title")} /></label>
      <div className="grid">
        {select("type", c.types)}
        {select("severity", c.severities)}
        {select("priority", c.priorities)}
        {select("component", c.components, true)}
        {select("environment", c.environments)}
        {select("assignee", c.team, true)}
        <label><span>affected_version</span><input value={f.affected_version} onChange={set("affected_version")} /></label>
      </div>
      <div className="sets">
        <span className="label">labels</span>
        {c.labels.map((l) => (
          <label key={l} className="check">
            <input type="checkbox" checked={labels.includes(l)} onChange={(e) => setLabels(e.target.checked ? [...labels, l] : labels.filter((x) => x !== l))} /> {l}
          </label>
        ))}
      </div>
      <label className="wide"><span>description</span><textarea rows={10} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <div className="row">
        <button className="primary" disabled={busy || !f.title?.trim() || !f.type} onClick={submit}>Create</button>
        <a href="#/">Cancel</a>
        <span className="hint">Recorded as {meta.actor}, as an uncommitted file in {meta.worktree}.</span>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
