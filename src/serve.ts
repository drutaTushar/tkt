import { readFileSync, statSync } from "fs";
import { buildTicket } from "./commands/new";
import { EXIT, TktError } from "./errors";
import { parseFlags } from "./flags";
import type { Conditions } from "./ledger/ledger";
import { warn } from "./out";
import { mcpHandle } from "./mcp";
import { pinLists, pinsPath } from "./pins";
import { catalog, run } from "./report";
import { CONTRACT, SCALAR_FIELDS, SET_FIELDS, Tickets, VERSION, fieldOf, type Change, type ListItem } from "./tickets";
import { ASSETS } from "./web-assets";
import { Workstreams, type JournalQuery } from "./ws";

// tkt serve (docs/tkt-v2-spec.md §6): the web interface. Listens on
// 127.0.0.1 only and has no authentication: remote access goes through an
// authenticating proxy (minirex). The defences here are against other local
// pages and processes: Host allowlist (DNS rebinding), JSON-only writes and
// Origin checks (cross-site requests), a body limit, and a strict CSP.
//
// Routing ignores any path prefix a proxy adds (even one containing "/api/"):
// the last "/api/meta|events|tickets|reports|pins|ws|journal|mcp…" is an API route, embedded assets are
// matched by file name, and a path ending in "/" is the page.
//
// Theme: --theme, else TKT_THEME, else auto (follow the system). A fixed theme
// is set as data-theme on the page's <html>, so the first paint is right.
// Hosts such as minirex set TKT_THEME rather than the flag: an older tkt
// ignores the variable but rejects an unknown flag.

const MAX_BODY = 1 << 20;
const THEMES = ["auto", "light", "dark"];
const API_ROUTE = /^.*\/api\/((?:meta|events|tickets|reports|pins|ws|journal|mcp)(?:\/.*)?)$/;

export async function cmdServe(args: string[]) {
  const flags = parseFlags(args, ["port", "allow-host", "actor-header", "theme"]);
  const port = Number(flags.get("port") ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TktError(`--port expects 0-65535, got "${flags.get("port")}"`);
  const t = Tickets.open();
  const app = new App(t, flags.all("allow-host"), flags.get("actor-header") || null, themeOf(flags.get("theme")));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_BODY,
    fetch: (req, srv) => app.handle(req, srv.port ?? port),
    error: (e) => json({ error: `internal error: ${e.message}` }, 500),
  });
  app.port = server.port ?? port;
  console.log(JSON.stringify({ url: `http://127.0.0.1:${app.port}/`, pid: process.pid }));

  const stop = () => {
    app.close();
    server.stop(true);
    t.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await new Promise(() => {}); // run until signalled
}

class App {
  port = 0;
  private clients = 0;
  private scanner: ReturnType<typeof setInterval> | null = null;
  private csp: string;
  private page: string;
  readonly ws: Workstreams;
  private allow: string[];

  constructor(private t: Tickets, allowHosts: string[], private actorHeader: string | null, theme: string) {
    this.allow = allowHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
    const html = readFileSync(ASSETS["index.html"]!.path, "utf8");
    this.csp = cspFor(html);
    // The tab says which project it is: several boards are often open at once.
    const name = t.cfg.project?.name?.trim();
    const titled = name ? html.replace("<title>tkt</title>", `<title>tkt - ${escapeHtml(name)}</title>`) : html;
    this.page = theme === "auto" ? titled : titled.replace(/<html\b/i, `<html data-theme="${theme}"`);
    this.ws = new Workstreams(t);
  }

  close() {
    if (this.scanner) clearInterval(this.scanner);
    this.ws.close();
  }

  async handle(req: Request, port: number): Promise<Response> {
    this.port = port;
    if (!this.hostAllowed(req.headers.get("host"))) return json({ error: "host not allowed (start tkt serve with --allow-host <name>)" }, 403);
    const url = new URL(req.url);
    const write = req.method !== "GET" && req.method !== "HEAD";
    if (write) {
      const origin = req.headers.get("origin");
      if (origin !== null && !this.originAllowed(origin)) return json({ error: "origin not allowed" }, 403);
    }
    const route = API_ROUTE.exec(url.pathname)?.[1];
    try {
      if (route !== undefined) return await this.api(req, url, route, write);
      return this.asset(url.pathname);
    } catch (e) {
      return errorResponse(e);
    }
  }

  // ── Security checks ─────────────────────────────────────────────────────

  private hostAllowed(host: string | null): boolean {
    if (!host) return false;
    const h = host.toLowerCase();
    if (h === `127.0.0.1:${this.port}` || h === `localhost:${this.port}`) return true;
    return this.allow.some((a) => h === a || (!a.includes(":") && h.replace(/:\d+$/, "") === a));
  }

  private originAllowed(origin: string): boolean {
    try { return this.hostAllowed(new URL(origin).host); } catch { return false; }
  }

  // ── Static ──────────────────────────────────────────────────────────────

  private asset(path: string): Response {
    const name = path.endsWith("/") ? "index.html" : path.slice(path.lastIndexOf("/") + 1);
    const a = ASSETS[name];
    if (!a) return json({ error: "not found" }, 404);
    const headers: Record<string, string> = {
      "content-type": a.type, "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    };
    if (name === "index.html") Object.assign(headers, { "content-security-policy": this.csp, "x-frame-options": "DENY" });
    return new Response(name === "index.html" ? this.page : Bun.file(a.path), { headers });
  }

  // ── API ─────────────────────────────────────────────────────────────────

  private async api(req: Request, url: URL, route: string, write: boolean): Promise<Response> {
    const t = this.t;
    const parts = route.split("/").filter(Boolean);
    const scope = url.searchParams.get("scope") === "branch" ? "branch" : "live";
    const actor = this.actorOf(req);
    const method = req.method;

    if (write) {
      const type = req.headers.get("content-type") ?? "";
      if (!/^application\/json\b/i.test(type)) return json({ error: "send JSON (Content-Type: application/json)" }, 415);
    }

    if (parts[0] === "meta" && parts.length === 1 && method === "GET") return json(this.meta(actor));
    if (parts[0] === "events" && parts.length === 1 && method === "GET") return this.events(req, url);
    if (parts[0] === "pins" && method === "GET" && parts.length === 1) return json(pinLists(t, scope));
    if (parts[0] === "ws" && method === "GET") return json(this.wsRoute(parts.slice(1).map(decodeURIComponent), url.searchParams, scope));
    if (parts[0] === "journal" && method === "GET" && parts.length === 1) return json(this.journalRoute(undefined, url.searchParams, scope));
    if (parts[0] === "mcp" && parts.length === 1) {
      if (method !== "POST") return json({ error: "MCP: POST JSON-RPC messages here" }, 405, { allow: "POST" });
      let msg: unknown;
      try { msg = JSON.parse(await req.text()); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
      const r = mcpHandle(msg, { t, w: this.ws, actor });
      return r === null ? new Response(null, { status: 202 }) : json(r);
    }
    if (parts[0] === "reports" && method === "GET" && parts.length <= 2) {
      if (parts.length === 1) return json(catalog(t));
      const values = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "scope"));
      return json(run(t, decodeURIComponent(parts[1]!), values, scope));
    }
    if (parts[0] !== "tickets") return json({ error: "not found" }, 404);

    if (parts.length === 1 && method === "GET") {
      const cursor = t.ledger.changes(undefined, 0, undefined, true).cursor; // before listing: no change can fall in between
      return json({ cursor, tickets: filter(t, t.list(scope), url.searchParams) });
    }
    if (parts.length === 1 && method === "POST") {
      const body = await readJson(req);
      const fields: Record<string, string> = { ...stringMap(body.fields, "fields") };
      const sets = body.sets ?? {};
      for (const k of SET_FIELDS) if (sets[k] !== undefined) fields[k] = list(sets[k], `sets.${k}`).join(",");
      if (body.description !== undefined) fields.description = str(body.description, "description");
      for (const k of Object.keys(fields)) {
        if (![...SCALAR_FIELDS, ...SET_FIELDS, "description"].includes(k)) throw new TktError(`Unknown field "${k}".`);
      }
      const r = t.withActor(actor, () => t.create(buildTicket(fields, undefined, t.cfg, t.writer)));
      return json(r, 201);
    }

    const id = decodeURIComponent(parts[1] ?? "");
    if (parts.length === 2 && method === "GET") {
      const ticket = t.mustGet(id, scope);
      return json({ ...ticket, timeline: t.log(id, scope) });
    }
    if (parts.length === 2 && method === "PATCH") {
      const body = await readJson(req);
      const cond: Conditions = {};
      const ifMatch = req.headers.get("if-match");
      if (ifMatch !== null) {
        const m = /^(?:W\/)?"?(\d+)"?$/.exec(ifMatch.trim());
        if (!m) throw new TktError(`If-Match expects "<rev>", got ${ifMatch}`);
        cond.ifRev = Number(m[1]);
      }
      if (body.if !== undefined) cond.ifFields = conditionMap(body.if);
      const ch: Change = {};
      if (body.set !== undefined) ch.set = stringMap(body.set, "set");
      if (body.sets !== undefined) ch.sets = listMap(body.sets, "sets");
      if (body.add !== undefined) ch.add = listMap(body.add, "add");
      if (body.remove !== undefined) ch.remove = listMap(body.remove, "remove");
      if (body.description !== undefined) {
        if (cond.ifRev === undefined) throw new TktError("A description change replaces the whole text: send If-Match with the rev you edited.");
        ch.description = str(body.description, "description");
      }
      return json(t.withActor(actor, () => t.update(id, ch, cond)));
    }
    if (parts.length === 3 && parts[2] === "comments" && method === "POST") {
      const body = await readJson(req);
      return json(t.withActor(actor, () => t.comment(id, str(body.body, "body"))), 201);
    }
    return json({ error: "not found" }, 404);
  }

  /** GET api/ws[?all=1], api/ws/<name>[?log=1&since=T], api/ws/<name>/journal?n&from&to&last&after&since&until&kind&grep&full&count&kinds */
  private wsRoute(parts: string[], q: URLSearchParams, scope: "live" | "branch"): unknown {
    const w = this.ws;
    if (parts.length === 0) return w.list(scope, q.get("all") === "1");
    const name = parts[0]!;
    if (parts.length === 1) return q.get("log") === "1" ? w.log(name, scope, q.get("since") ?? undefined) : w.mustGet(name, scope);
    if (parts.length === 2 && parts[1] === "journal") return this.journalRoute(name, q, scope);
    throw new TktError("not found", 1);
  }

  /** Journal entries of one workstream, or (no name) of all: the CLI's options as query parameters. */
  private journalRoute(name: string | undefined, q: URLSearchParams, scope: "live" | "branch"): unknown {
    const w = this.ws;
    if (q.get("kinds") === "1") return w.kinds(name, scope);
    const jq: JournalQuery = {};
    for (const k of ["n", "from", "to", "last", "after"] as const) {
      const v = q.get(k);
      if (v === null) continue;
      if (!/^\d+$/.test(v)) throw new TktError(`${k} expects a whole number, got "${v}"`);
      jq[k] = Number(v);
    }
    for (const k of ["since", "until", "kind", "grep"] as const) { const v = q.get(k); if (v) jq[k] = v; }
    if (q.get("count") === "1") return { count: w.journal(name, { ...jq, last: jq.last ?? Infinity }, scope).length };
    const full = q.get("full") === "1" || jq.n !== undefined || jq.from !== undefined;
    return w.journal(name, jq, scope).map((e) => (full ? e : { name: e.name, n: e.n, at: e.at, actor: e.actor, kind: e.kind, title: e.title }));
  }


  private actorOf(req: Request): string | null {
    if (!this.actorHeader) return null;
    const v = req.headers.get(this.actorHeader)?.trim();
    return v ? v : null;
  }

  private meta(actor: string | null) {
    const t = this.t;
    const c = t.cfg;
    const here = t.ledger.worktrees().find((w) => w.top === t.ledger.top);
    return {
      project: c.project, version: VERSION, contract: CONTRACT,
      actor: t.withActor(actor, () => t.writer),
      worktree: t.ledger.top, branch: here?.branch ?? "",
      uncommitted: uncommitted(t),
      config: {
        types: c.types ?? [], statuses: c.statuses ?? [], severities: c.severities ?? [], priorities: c.priorities ?? [],
        components: c.components ?? [], labels: c.labels ?? [], environments: c.environments ?? [], team: c.team ?? [],
        defaults: c.defaults ?? {}, workflow: t.wf,
      },
    };
  }

  // ── Server-sent events ──────────────────────────────────────────────────

  private events(req: Request, url: URL): Response {
    const t = this.t;
    let cursor = req.headers.get("last-event-id") || url.searchParams.get("since") || t.ledger.changes(undefined, 0, undefined, true).cursor;
    const enc = new TextEncoder();
    let stop = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const send = (s: string) => {
          try { controller.enqueue(enc.encode(s)); } catch { stop(); }
        };
        const pinsFile = pinsPath(t);
        const pinsSig = () => { try { const s = statSync(pinsFile); return `${s.size}:${s.mtimeMs}`; } catch { return ""; } };
        let pins = pinsSig();
        const wsSig = () => { try { return this.ws.ledger.changes(undefined, 0, undefined, true, false).cursor; } catch { return ""; } };
        let ws = wsSig();
        const poll = () => {
          const p = pinsSig();
          if (p !== pins) { pins = p; send("event: pins\ndata: {}\n\n"); }
          const w = wsSig();
          if (w !== ws) { ws = w; send("event: ws\ndata: {}\n\n"); }
          try {
            for (let more = true; more;) {
              const page = t.ledger.changes(cursor, 500, undefined, false, false); // the shared scanner scans
              if (page.reset) {
                cursor = page.cursor;
                send(`id: ${cursor}\nevent: reset\ndata: {}\n\n`);
                return;
              }
              const epoch = page.cursor.split(":")[0];
              for (const r of page.rows) {
                send(`id: ${epoch}:${r.seq}\ndata: ${JSON.stringify({ ticket: r.stream, kind: r.kind, actor: r.actor, op: r.op, event: r.event })}\n\n`);
              }
              cursor = page.cursor;
              more = page.rows.length === 500;
            }
          } catch (e: any) {
            if (/invalid cursor/.test(e.message)) {
              cursor = t.ledger.changes(undefined, 0, undefined, true, false).cursor;
              send(`id: ${cursor}\nevent: reset\ndata: {}\n\n`);
            }
          }
        };
        send("retry: 2000\n\n");
        poll();
        const poller = setInterval(poll, 250);
        const beat = setInterval(() => send(": keep-alive\n\n"), 5000);
        this.connected(+1);
        let open = true;
        stop = () => {
          if (!open) return;
          open = false;
          clearInterval(poller);
          clearInterval(beat);
          this.connected(-1);
          try { controller.close(); } catch {}
        };
        req.signal.addEventListener("abort", () => stop());
      },
      cancel: () => stop(),
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" },
    });
  }

  /** Rescan the files once a second, only while someone is listening. */
  private connected(delta: number) {
    this.clients += delta;
    if (this.clients > 0 && !this.scanner) {
      this.scanner = setInterval(() => {
        try { this.t.ledger.refresh(); this.ws.ledger.refresh(); } catch (e: any) { warn(`scan failed: ${e.message}`); }
      }, 1000);
    } else if (this.clients === 0 && this.scanner) {
      clearInterval(this.scanner);
      this.scanner = null;
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

function errorResponse(e: unknown): Response {
  if (e instanceof TktError) {
    if (e.code === EXIT.CONFLICT) return json({ error: e.message, changes: e.changes ?? [] }, 409);
    if (e.code === EXIT.BUSY) return json({ error: e.message }, 503, { "retry-after": "1" });
    if (/not found/i.test(e.message) || /^No (workstream|shape) /.test(e.message)) return json({ error: e.message }, 404);
    return json({ error: e.message }, e.code === 413 ? 413 : 400);
  }
  return json({ error: `internal error: ${(e as Error)?.message ?? e}` }, 500);
}

async function readJson(req: Request): Promise<any> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) throw new TktError("request too large (1 MiB at most)", 413);
  const text = await req.text();
  if (text.length > MAX_BODY) throw new TktError("request too large (1 MiB at most)", 413);
  try {
    const v = JSON.parse(text || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch (e: any) {
    throw new TktError(`invalid JSON body: ${e.message}`);
  }
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string") throw new TktError(`${name}: expected a string`);
  return v;
}

function list(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new TktError(`${name}: expected a list of strings`);
  return v;
}

function stringMap(v: unknown, name: string): Record<string, string> {
  if (v === undefined) return {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TktError(`${name}: expected an object`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x, `${name}.${k}`)]));
}

function listMap(v: unknown, name: string): Record<string, string[]> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TktError(`${name}: expected an object`);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, list(x, `${name}.${k}`)]));
}

function conditionMap(v: unknown): Record<string, string | string[]> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TktError("if: expected an object");
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? list(x, `if.${k}`) : str(x, `if.${k}`)]));
}

/** Query filters for api/tickets, as on the command line. */
function filter(t: Tickets, items: ListItem[], q: URLSearchParams): ListItem[] {
  let out = q.get("ready") === "1" ? t.ready(items) : items;
  for (const f of ["status", "assignee", "component", "type", "priority", "severity"]) {
    const v = q.get(f);
    if (v === null) continue;
    const want = v.split(",").map((x) => x.trim().toLowerCase());
    out = out.filter((i) => want.includes((i.fields[f] ?? "").toLowerCase()));
  }
  const label = q.get("label");
  if (label) out = out.filter((i) => (i.sets.labels ?? []).some((l) => l.toLowerCase() === label.toLowerCase()));
  if (q.get("conflicted") === "1") out = out.filter((i) => i.conflicts.length > 0);
  if (q.get("unmerged") === "1") out = out.filter((i) => i.unmerged);
  const text = q.get("q")?.trim().toLowerCase();
  if (text) out = out.filter((i) => i.id.toLowerCase().includes(text) || fieldOf(i, "title").toLowerCase().includes(text));
  return out;
}

/** Uncommitted ticket event files in the server's worktree (null without git). */
function uncommitted(t: Tickets): number | null {
  if (!t.ledger.repo) return null;
  const r = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all", "--", t.ledger.rel], { cwd: t.ledger.top });
  if (r.exitCode !== 0) return null;
  const event = new RegExp(`/[0-9a-f]/[^/]+/[^/]+\\.md$`);
  return r.stdout.toString().split("\n").filter((l) => l && event.test(l.slice(3)) && !l.includes("/.view/")).length;
}

/** --theme, else TKT_THEME, else auto. An unknown TKT_THEME only warns: a host may
 *  name a theme this tkt doesn't have, and the board should still start. */
function themeOf(flag: string | undefined): string {
  if (flag !== undefined) {
    const v = flag.trim().toLowerCase();
    if (!THEMES.includes(v)) throw new TktError(`--theme expects auto, light or dark, got "${flag}"`);
    return v;
  }
  const v = (process.env.TKT_THEME ?? "").trim().toLowerCase();
  if (!v || THEMES.includes(v)) return v || "auto";
  warn(`TKT_THEME="${process.env.TKT_THEME}" is not a theme (auto, light, dark); using auto`);
  return "auto";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** CSP for the page: its own files, plus its one inline script (by hash). */
function cspFor(html: string): string {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${new Bun.CryptoHasher("sha256").update(m[1]!).digest("base64")}'`);
  return [
    "default-src 'none'", `script-src 'self' ${hashes.join(" ")}`.trim(), "style-src 'self'", "img-src 'self' data:",
    "connect-src 'self'", "font-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join("; ");
}
