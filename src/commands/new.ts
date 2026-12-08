import { spawnSync } from "child_process";
import { findRoot, loadConfig, toYadList, type TktConfig } from "../config";
import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { actor, canonical, createTicket, openStore } from "../store";
import type { Ticket } from "../schema";

const FIELD_FLAGS = [
  "title", "type", "severity", "priority", "component", "labels", "reporter", "assignee",
  "reproducible", "repro-rate", "environment", "env", "affected-version", "version",
  "date-observed", "date", "screenshot", "logfile", "log-file", "description",
];

export async function cmdNew(args: string[]) {
  // `tkt new [type] [flags]` — the positional type is optional.
  const positionalType = args[0] && !args[0].startsWith("--") ? args[0] : undefined;
  const flags = parseFlags(positionalType ? args.slice(1) : args, [...FIELD_FLAGS, "json", "interactive"]);
  const cfg = loadConfig(findRoot());

  let fields: Record<string, string>;
  if (flags.has("json")) {
    const parsed = JSON.parse(await readStdin());
    fields = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)]));
  } else if (flags.has("interactive") || flags.names().length === 0) {
    fields = runYad(positionalType ?? cfg.defaults.type, cfg); // no lock held while the form is open
  } else {
    fields = Object.fromEntries(flags.names().map((n) => [n.replace(/-/g, "_"), flags.get(n)!]));
  }

  const ticket = buildTicket(fields, positionalType, cfg);
  const store = openStore();
  const { ticket: t, path } = createTicket(store, ticket);
  console.log(`Created ${t.id}: ${path}`);
}

export function buildTicket(f: Record<string, string>, positionalType: string | undefined, cfg: TktConfig): Ticket {
  const now = new Date().toISOString();
  const pick = (...keys: string[]) => keys.map((k) => f[k]).find((v) => v !== undefined && v !== "");
  const enumOr = (field: string, value: string | undefined, fallback: string) =>
    canonical(cfg, field, value ?? fallback);

  const component = pick("component");
  return {
    id: "",
    title: (pick("title") ?? "").trim(),
    type: enumOr("type", pick("type") ?? positionalType, cfg.defaults.type),
    status: canonical(cfg, "status", cfg.statuses.includes("open") ? "open" : cfg.statuses[0] ?? "open"),
    severity: enumOr("severity", pick("severity"), cfg.defaults.severity),
    priority: enumOr("priority", pick("priority"), cfg.defaults.priority),
    component: component ? canonical(cfg, "component", component) : "",
    labels: splitList(pick("labels") ?? "").map((l) => canonical(cfg, "labels", l)),
    reporter: pick("reporter") ?? actor(),
    assignee: pick("assignee") ?? "",
    reproducible: boolVal(pick("reproducible"), true),
    repro_rate: numVal(pick("repro_rate"), 100),
    environment: enumOr("environment", pick("environment", "env"), cfg.defaults.environment),
    affected_version: pick("affected_version", "version") ?? "",
    date_observed: pick("date_observed", "date") ?? now.slice(0, 10),
    screenshot: pick("screenshot") ?? "",
    logfile: pick("logfile", "log_file") ?? "",
    description: f.description ?? "",
    created_at: now,
    updated_at: now,
    rev: 1,
    extra: {},
    comments: [],
  };
}

// ── yad form ──────────────────────────────────────────────────────────────

const YAD_FIELDS = [
  "title", "reporter", "component", "severity", "priority", "type", "environment",
  "affected_version", "date_observed", "assignee", "labels", "reproducible",
  "repro_rate", "screenshot", "logfile", "description",
] as const;

function runYad(type: string, cfg: TktConfig): Record<string, string> {
  const typeDefault = cfg.types.find((t) => t.toLowerCase() === type.toLowerCase()) ?? cfg.defaults.type;
  const DESC_DEFAULT = "## Steps to reproduce\n1.\n\n## Expected\n\n## Actual\n";

  const result = spawnSync(
    "yad",
    [
      "--form",
      "--title=New Ticket",
      "--text=Fill in ticket details",
      "--width=640", "--height=760",
      "--quoted-output",
      "--separator= ",
      "--date-format=%Y-%m-%d",
      "--field=Title", "",
      "--field=Reporter", actor(),
      "--field=Component:CB", toYadList(cfg.components),
      "--field=Severity:CB", toYadList(cfg.severities, cfg.defaults.severity),
      "--field=Priority:CB", toYadList(cfg.priorities, cfg.defaults.priority),
      "--field=Type:CB", toYadList(cfg.types, typeDefault),
      "--field=Environment:CB", toYadList(cfg.environments, cfg.defaults.environment),
      "--field=Affected version", "",
      "--field=Date observed:DT", new Date().toISOString().slice(0, 10),
      "--field=Assignee", "",
      "--field=Labels (comma-separated)", "",
      "--field=Reproducible:CHK", "TRUE",
      "--field=Repro rate %:NUM", "100!0..100!5",
      "--field=Screenshot:FL", "",
      "--field=Log file:FL", "",
      "--field=Description:TXT", DESC_DEFAULT,
    ],
    { encoding: "utf8" },
  );

  if (result.error) throw new TktError(`Could not run yad: ${result.error.message}. Use flags instead: tkt new bug --title "..."`);
  if (result.status !== 0) throw new TktError("Cancelled.");
  return parseYadOutput(result.stdout);
}

/** Map yad --quoted-output to named fields. Pure function, unit-tested. */
export function parseYadOutput(stdout: string): Record<string, string> {
  const values = splitShellWords(stdout);
  if (values.length !== YAD_FIELDS.length) {
    throw new TktError(`Unexpected yad output: expected ${YAD_FIELDS.length} fields, got ${values.length}`);
  }
  const out: Record<string, string> = {};
  YAD_FIELDS.forEach((name, i) => { out[name] = values[i] ?? ""; });
  // TXT fields are additionally escaped by yad (escape_str: \n \t \\).
  out.description = decodeYadText(out.description ?? "");
  return out;
}

/** Split POSIX-shell-quoted words ('…', "…", \x). Empty quoted words are kept. */
export function splitShellWords(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inWord = false;
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new TktError("Unexpected yad output: unterminated quote");
      cur += s.slice(i + 1, j); inWord = true; i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length && '"\\$`\n'.includes(s[j + 1]!)) { cur += s[j + 1]; j += 2; }
        else { cur += s[j]; j++; }
      }
      if (j >= s.length) throw new TktError("Unexpected yad output: unterminated quote");
      inWord = true; i = j + 1;
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[i + 1]; inWord = true; i += 2;
    } else if (c === " " || c === "\t" || c === "\n") {
      if (inWord) { out.push(cur); cur = ""; inWord = false; }
      i++;
    } else {
      cur += c; inWord = true; i++;
    }
  }
  if (inWord) out.push(cur);
  return out;
}

export function decodeYadText(s: string): string {
  const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"' };
  return s.replace(/\\(.)/gs, (m, c) => map[c] ?? m);
}

// ── helpers ───────────────────────────────────────────────────────────────

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function splitList(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

function boolVal(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return /^(?:true|yes|on|1)$/i.test(v);
}

function numVal(v: string | undefined, fallback: number): number {
  const n = Number((v ?? "").replace(",", "."));
  return v === undefined || v === "" || !Number.isFinite(n) ? fallback : n;
}
