import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

// The tkt web interface (docs/tkt-v2-spec.md §6.3): board, list, reports,
// ticket and new-ticket pages over the HTTP API, with pins shown (not changed) everywhere. Routing is in the URL hash and every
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
  const pins = useMemo(() => {
    const byId = new Map<string, Pin[]>();
    for (const l of pinLists) for (const p of l.tickets) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
    return { byId, lists: pinLists.map((l) => l.list) };
  }, [pinLists]);

  useEffect(() => { loadMeta().catch((e) => setFatal(explain(e))); }, [loadMeta]);
  useEffect(() => { loadPins(); }, [loadPins]);

  useEffect(() => {
    let es: EventSource | null = null;
    let closed = false;
    loadList().then((cursor) => {
      if (closed) return;
      es = new EventSource(`api/events?since=${encodeURIComponent(cursor)}`);
      es.onopen = () => { setConn("live"); loadPins(); };
      es.addEventListener("pins", () => loadPins());
      es.onerror = () => setConn("reconnecting");
      es.onmessage = (m) => {
        const d = JSON.parse(m.data) as { ticket: string; actor: string | null };
        setBumps((b) => ({ ...b, [d.ticket]: { n: (b[d.ticket]?.n ?? 0) + 1, actor: d.actor } }));
        setTick((n) => n + 1);
        refresh();
      };
      es.addEventListener("reset", () => {
        setBumps((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, { ...v, n: v.n + 1 }])));
        setTick((n) => n + 1);
        refresh();
        loadPins();
      });
    }).catch((e) => setFatal(explain(e)));
    return () => { closed = true; es?.close(); };
  }, [loadList, refresh, loadPins]);

  if (fatal) return <div className="fatal">Cannot reach tkt: {fatal}</div>;
  if (!meta) return <div className="loading">Loading…</div>;

  const page = route[0] ?? "";
  let body: ReactNode;
  if (page === "t" && route[1]) {
    body = <TicketPage key={`${route[1]}:${scope}`} id={route[1]} scope={scope} meta={meta} bump={bumps[route[1]]} onSaved={refresh} />;
  } else if (page === "reports") {
    body = <Reports meta={meta} scope={scope} tick={tick} name={route[1] || "activity"} />;
  } else if (page === "new") {
    body = <NewTicket meta={meta} onCreated={(id) => { refresh(); location.hash = `#/t/${id}`; }} />;
  } else {
    body = <Overview meta={meta} items={items} mode={page === "list" ? "list" : "board"} scope={scope} f={filters} setF={setFilters} pins={pins} onSaved={refresh} setNotice={setNotice} />;
  }
  const done = meta.config.workflow.done;
  const openPins = items.filter((i) => pins.byId.has(i.id) && !done.includes(i.fields.status ?? "")).length;

  return (
    <PinsCtx.Provider value={pins.byId}>
      <header className="top">
        <a className="brand" href="#/">{meta.project.name}</a>
        <nav>
          <a href="#/" className={page === "" ? "on" : ""}>Board</a>
          <a href="#/list" className={page === "list" ? "on" : ""}>List</a>
          <a href="#/reports" className={page === "reports" ? "on" : ""}>Reports</a>
        </nav>
        <div className="scope" role="group" aria-label="View">
          <button className={scope === "live" ? "on" : ""} onClick={() => setScope("live")} title="Every worktree and unmerged branch on this machine">Live</button>
          <button className={scope === "branch" ? "on" : ""} onClick={() => setScope("branch")} title="Only what is in this checkout">Branch: {meta.branch || "?"}</button>
        </div>
        <GoTo meta={meta} items={items} />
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
    </PinsCtx.Provider>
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
 * The top bar's search, on every page: matching tickets (not done first, then the most
 * recently changed) drop down under it; Enter or a click opens one. "/" focuses it.
 */
function GoTo({ meta, items }: { meta: Meta; items: Item[] }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLInputElement>(null);
  const done = meta.config.workflow.done;
  const hits = useMemo(() => !q.trim() ? [] : items.filter((i) => matches(i, q)).sort((a, b) =>
    Number(done.includes(a.fields.status ?? "")) - Number(done.includes(b.fields.status ?? "")) ||
    b.updated_at.localeCompare(a.updated_at)), [items, q, done]);
  const shown = hits.slice(0, GOTO_SHOWN);
  const cur = Math.min(at, shown.length - 1);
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
  useEffect(() => { if (listed && shown[cur]) document.getElementById(`goto-${shown[cur].id}`)?.scrollIntoView({ block: "nearest" }); }, [listed, cur, shown]);

  const go = (i: Item | undefined) => {
    if (!i) return;
    location.hash = `#/t/${encodeURIComponent(i.id)}`;
    setQ("");
    box.current?.blur();
  };
  return (
    <div className="goto">
      <input ref={box} type="search" placeholder="Go to ticket (/)" aria-label="Go to ticket" role="combobox"
        aria-expanded={listed} aria-controls="goto-list" aria-activedescendant={listed && shown[cur] ? `goto-${shown[cur].id}` : undefined}
        value={q} onChange={(e) => { setQ(e.target.value); setAt(0); setOpen(true); }}
        onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setAt(Math.min(cur + 1, shown.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setAt(Math.max(cur - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); go(shown[cur]); }
          else if (e.key === "Escape") { e.preventDefault(); if (q) setQ(""); else box.current?.blur(); }
        }} />
      {listed ? (
        <ul id="goto-list" role="listbox" className="goto-list" onMouseDown={(e) => e.preventDefault()}>
          {shown.map((i, k) => (
            <li key={i.id} id={`goto-${i.id}`} role="option" aria-selected={k === cur}
              className={`${k === cur ? "on" : ""} ${done.includes(i.fields.status ?? "") ? "done" : ""}`}
              onMouseEnter={() => setAt(k)} onClick={() => go(i)}>
              <span className="id">{i.id}</span>
              <span className="t">{i.fields.title || "(untitled)"}</span>
              <span className="pill">{i.fields.status}</span>
            </li>
          ))}
          {!shown.length ? <li className="empty">No ticket matches</li> : null}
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
