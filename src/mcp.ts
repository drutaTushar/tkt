import { TktError } from "./errors";
import { parseFlags } from "./flags";
import { Tickets, VERSION } from "./tickets";
import { Workstreams, valueAt, type JournalQuery, type RecordRequest } from "./ws";

// MCP for workstreams (docs/workstreams-design.md §9): two tools, `record` and
// `read`, whose arguments are the CLI's request and options as JSON. Tickets
// are not exposed: agents use the CLI for them. Two transports share this
// handler: `tkt mcp` (stdio, newline-delimited JSON-RPC; the actor is the
// session's TKT_ACTOR) and `tkt serve`'s api/mcp (Streamable HTTP, JSON
// responses only, no sessions).

const VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

export const TOOLS = [
  {
    name: "record",
    description:
      "Write to a workstream of this repository in one atomic call: a journal entry, a state patch and ticket set changes (any of them). " +
      "`state` is a JSON merge patch: send only what changed; objects merge, arrays and values replace, null deletes. The first record of a workstream needs state.title. " +
      "You choose the shape. Reserved: state title (one line), status (one word), summary (1-3 sentences), shape (a shape to follow); entry title (required), kind (your label), tickets (ids). " +
      "Keep the state a summary a person reads in two minutes; link to details (repository paths, entry numbers, ticket ids).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Workstream name: lowercase letters, digits, - and _" },
        state: { type: "object", description: "JSON merge patch for the state" },
        entry: { type: "object", description: "One journal entry; needs title" },
        tickets: { type: "object", properties: { add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } } },
        if_rev: { type: "integer", description: "Only if the state is still at this rev (when you rewrite something you read)" },
      },
      required: ["name"],
    },
  },
  {
    name: "read",
    description:
      "Read workstreams. {} lists them; {name} gives the state, its tickets' progress and the latest journal headlines; " +
      "{name, section: \"phases.p2\"} one part; {name, log: true, since} the state's history (patches); " +
      "{name?, journal: {...}} journal entries, oldest first, as headlines unless full (n, from/to, last, after, since/until dates, kind, grep words, count, kinds); " +
      "{shapes: true} / {shape: NAME} the shapes this repository offers.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        all: { type: "boolean", description: "Include done and dropped workstreams in the list" },
        section: { type: "string" },
        log: { type: "boolean" },
        since: { type: "string", description: "With log: a date (YYYY-MM-DD) or time" },
        journal: {
          type: "object",
          properties: {
            n: { type: "integer" }, from: { type: "integer" }, to: { type: "integer" }, last: { type: "integer" }, after: { type: "integer" },
            since: { type: "string" }, until: { type: "string" }, kind: { type: "string" }, grep: { type: "string" },
            full: { type: "boolean" }, count: { type: "boolean" }, kinds: { type: "boolean" },
          },
        },
        shapes: { type: "boolean" },
        shape: { type: "string" },
        branch: { type: "boolean", description: "Only this checkout, not the live view" },
      },
    },
  },
];

export interface McpContext { t: Tickets; w: Workstreams; actor: string | null }

/** One JSON-RPC message (or a batch) in, the response out; null for notifications. */
export function mcpHandle(msg: any, ctx: McpContext): unknown {
  if (Array.isArray(msg)) {
    const out = msg.map((m) => mcpHandle(m, ctx)).filter((r) => r !== null);
    return out.length ? out : null;
  }
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } };
  }
  const notification = msg.id === undefined || msg.id === null;
  if (notification) return null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok({
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS.at(-1),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "tkt", version: VERSION },
        instructions: "Workstreams of this git repository: a summary state, a ticket set and a journal per story, committed with the code. Read before you write; write only what changed.",
      });
    }
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      try {
        const result = name === "record" ? recordTool(ctx, args) : name === "read" ? readTool(ctx, args) : undefined;
        if (result === undefined) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool "${name}". Tools: record, read.` } };
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false });
      } catch (e: any) {
        return ok({ content: [{ type: "text", text: e instanceof TktError ? e.message : `tkt: ${e?.message ?? e}` }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

function recordTool(ctx: McpContext, args: any): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new TktError("Arguments must be an object with a name.");
  const { name, ...req } = args;
  if (typeof name !== "string") throw new TktError('"name" is required: the workstream to write to.');
  return ctx.t.withActor(ctx.actor, () => ctx.w.record(name, req as RecordRequest));
}

function readTool(ctx: McpContext, a: any): unknown {
  if (!a || typeof a !== "object" || Array.isArray(a)) a = {};
  const w = ctx.w;
  const scope = a.branch ? "branch" : "live";
  if (a.shapes) return w.shapes();
  if (typeof a.shape === "string") return w.shape(a.shape).file;
  const name: string | undefined = typeof a.name === "string" ? a.name : undefined;
  if (a.journal !== undefined) {
    const j = typeof a.journal === "object" && a.journal ? a.journal : {};
    if (j.kinds) return w.kinds(name, scope);
    const q: JournalQuery = {};
    for (const k of ["n", "from", "to", "last", "after"] as const) {
      if (j[k] === undefined) continue;
      if (!Number.isInteger(j[k]) || j[k] < 0) throw new TktError(`journal.${k} must be a whole number.`);
      q[k] = j[k];
    }
    for (const k of ["since", "until", "kind", "grep"] as const) if (typeof j[k] === "string") q[k] = j[k];
    if (j.count) return { count: w.journal(name, { ...q, last: q.last ?? Infinity }, scope).length };
    const full = !!j.full || q.n !== undefined || q.from !== undefined;
    return w.journal(name, q, scope).map((e) => (full ? e : { name: e.name, n: e.n, at: e.at, actor: e.actor, kind: e.kind, title: e.title }));
  }
  if (name === undefined) return w.list(scope, !!a.all);
  if (a.log) return w.log(name, scope, typeof a.since === "string" ? a.since : undefined);
  const v = w.mustGet(name, scope);
  if (typeof a.section === "string") {
    const value = valueAt(v.state, a.section);
    if (value === undefined) throw new TktError(`${v.name} has no ${a.section}. Its sections: ${Object.keys(v.state).join(", ") || "none"}.`);
    return { name: v.name, path: a.section, value };
  }
  return v;
}

/** tkt mcp: MCP over stdio for one client session. */
export async function cmdMcp(args: string[]) {
  parseFlags(args, []);
  const t = Tickets.open();
  const w = new Workstreams(t);
  const ctx: McpContext = { t, w, actor: null };
  const write = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: unknown;
      try { msg = JSON.parse(line); } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      const r = mcpHandle(msg, ctx);
      if (r !== null) write(r);
    }
  }
  w.close();
  t.close();
}
