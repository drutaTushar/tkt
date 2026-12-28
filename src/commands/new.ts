import { relative } from "path";
import type { TktConfig } from "../config";
import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { print, readStdin } from "../out";
import { Tickets, type NewTicket } from "../tickets";
import { Workstreams, wsName } from "../ws";

const FIELD_FLAGS = [
  "title", "type", "severity", "priority", "component", "labels", "reporter", "assignee",
  "reproducible", "repro-rate", "environment", "env", "affected-version", "version",
  "date-observed", "date", "screenshot", "logfile", "log-file", "description", "depends-on",
];

/**
 * tkt new [type] --title "..." [--field value ...] [--json]
 * tkt new [type] --stdin [--json]      (a JSON object of fields on stdin)
 * Without field flags, --json reads stdin too (v1 behaviour).
 * --json prints the write result as JSON.
 */
export async function cmdNew(args: string[]) {
  const positionalType = args[0] && !args[0].startsWith("--") ? args[0] : undefined;
  const flags = parseFlags(positionalType ? args.slice(1) : args, [...FIELD_FLAGS, "json", "stdin", "ws"]);
  const t = Tickets.open();

  let fields: Record<string, string>;
  let wsFlag = flags.get("ws");
  const given = flags.names().filter((n) => FIELD_FLAGS.includes(n));
  if (flags.has("stdin") || (flags.has("json") && given.length === 0)) {
    const parsed = JSON.parse(await readStdin());
    if (typeof parsed.ws === "string" && !flags.has("ws")) wsFlag = parsed.ws;
    delete parsed.ws;
    fields = Object.fromEntries(Object.entries(parsed).map(([k, v]) =>
      [k, v === null || v === undefined ? "" : Array.isArray(v) ? v.join(",") : String(v)]));
  } else if (given.length === 0) {
    throw new TktError(`Usage: tkt new [type] --title "..." [--severity --priority --component --labels a,b --description ...]\n       tkt new [type] --stdin   (fields as a JSON object)`);
  } else {
    fields = Object.fromEntries(given.map((n) => [n.replace(/-/g, "_"), flags.get(n)!]));
  }

  // --ws NAME: check the workstream first, so a typo files nothing.
  const w = wsFlag !== undefined ? new Workstreams(t) : null;
  const ws = wsFlag !== undefined ? wsName(wsFlag) : null;
  try {
    if (w && ws && w.get(ws)?.rev == null) throw new TktError(`No workstream ${ws} with a state. Workstreams: ${w.list("live", true).filter((x) => x.rev !== null).map((x) => x.name).join(", ") || "none"}.`);
    const r = t.create(buildTicket(fields, positionalType, t.cfg, t.actor));
    if (w && ws) {
      try {
        w.record(ws, { tickets: { add: [r.id] } });
      } catch (e: any) {
        throw new TktError(`Created ${r.id}, but could not add it to workstream ${ws}: ${e.message}
Retry with: tkt record ${ws} --add-ticket ${r.id}`, e.code ?? 1);
      }
    }
    print(ws ? { ...r, ws } : r, `Created ${r.id}: ${relative(t.root, r.path!)}${ws ? `
Added to workstream ${ws}` : ""}`);
  } finally {
    w?.close();
  }
}

export function buildTicket(f: Record<string, string>, positionalType: string | undefined, cfg: TktConfig, actor: string): NewTicket {
  const pick = (...keys: string[]) => keys.map((k) => f[k]).find((v) => v !== undefined && v !== "");
  const title = (pick("title") ?? "").trim();
  if (!title) throw new TktError("A ticket needs a title (--title).");
  const statuses = cfg.statuses ?? [];
  return {
    fields: {
      title,
      type: pick("type") ?? positionalType ?? cfg.defaults.type,
      status: statuses.includes("open") ? "open" : statuses[0] ?? "open",
      severity: pick("severity") ?? cfg.defaults.severity,
      priority: pick("priority") ?? cfg.defaults.priority,
      component: pick("component") ?? "",
      reporter: pick("reporter") ?? actor,
      assignee: pick("assignee") ?? "",
      reproducible: pick("reproducible") ?? "true",
      repro_rate: pick("repro_rate") ?? "100",
      environment: pick("environment", "env") ?? cfg.defaults.environment,
      affected_version: pick("affected_version", "version") ?? "",
      date_observed: pick("date_observed", "date") ?? new Date().toISOString().slice(0, 10),
      screenshot: pick("screenshot") ?? "",
      logfile: pick("logfile", "log_file") ?? "",
    },
    sets: { labels: splitList(pick("labels") ?? ""), depends_on: splitList(pick("depends_on") ?? "") },
    description: f.description ?? "",
  };
}

// ── helpers ───────────────────────────────────────────────────────────────

function splitList(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}
