import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { findRoot, loadConfig, toYadList } from "../config";
import { generateId } from "../id";
import { serialize } from "../markdown";
import { openDb, upsertTicket } from "../db";
import type { Ticket } from "../schema";

export async function cmdNew(args: string[]) {
  const typeArg = (args[0] ?? "bug").toLowerCase();
  const flags = parseFlags(args.slice(1));
  const root = findRoot();
  const cfg = loadConfig(root);
  const ticketsDir = join(root, ".tickets");

  let fields: Record<string, string>;

  if (flags["--json"]) {
    // Read JSON from stdin (piped from bug-yad.sh)
    const raw = await readStdin();
    fields = JSON.parse(raw);
  } else if (flags["--interactive"] !== undefined || Object.keys(flags).length === 0) {
    fields = await runYad(typeArg, cfg);
  } else {
    // Strip "--" prefix and convert dashes to underscores: --date-observed → date_observed
    fields = Object.fromEntries(
      Object.entries(flags).map(([k, v]) => [k.replace(/^--/, "").replace(/-/g, "_"), v])
    );
  }

  const now = new Date().toISOString();
  const { id, shard } = generateId();

  const ticket: Ticket = {
    id,
    title: fields.title ?? "",
    type: capitalize(fields.type ?? cfg.defaults.type),
    status: "open",
    severity: capitalize(fields.severity ?? cfg.defaults.severity),
    priority: fields.priority ?? cfg.defaults.priority,
    component: fields.component ?? "",
    labels: splitList(fields.labels ?? ""),
    reporter: fields.reporter ?? process.env.USER ?? "",
    assignee: fields.assignee ?? "",
    reproducible: boolVal(fields.reproducible, true),
    repro_rate: Number(fields.repro_rate ?? 100),
    environment: fields.environment ?? fields.env ?? cfg.defaults.environment,
    affected_version: fields.affected_version ?? fields.version ?? "",
    date_observed: fields.date_observed ?? fields.date ?? now.slice(0, 10),
    screenshot: fields.screenshot ?? "",
    logfile: fields.logfile ?? fields.log_file ?? "",
    description: fields.description ?? "",
    created_at: now,
    updated_at: now,
    comments: [],
  };

  const shardDir = join(ticketsDir, shard);
  mkdirSync(shardDir, { recursive: true });
  const filePath = join(shardDir, `${id}.md`);
  writeFileSync(filePath, serialize(ticket));

  const db = openDb(ticketsDir);
  upsertTicket(db, ticket, filePath);

  console.log(`Created ${id}: ${filePath}`);
}

async function runYad(type: string, cfg: any): Promise<Record<string, string>> {
  const { spawnSync } = require("child_process");

  const components = toYadList(cfg.components);
  const severities = toYadList(cfg.severities, cfg.defaults.severity);
  const priorities = toYadList(cfg.priorities, cfg.defaults.priority);
  const types = toYadList(cfg.types, capitalize(type));
  const environments = toYadList(cfg.environments, cfg.defaults.environment);
  const dateStr = new Date().toISOString().slice(0, 10);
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
      "--field=Reporter", process.env.USER ?? "",
      "--field=Component:CB", components,
      "--field=Severity:CB", severities,
      "--field=Priority:CB", priorities,
      "--field=Type:CB", types,
      "--field=Environment:CB", environments,
      "--field=Affected version", "",
      "--field=Date observed:DT", dateStr,
      "--field=Assignee", "",
      "--field=Labels (comma-separated)", "",
      "--field=Reproducible:CHK", "TRUE",
      "--field=Repro rate %:NUM", "100!0..100!5",
      "--field=Screenshot:FL", "",
      "--field=Log file:FL", "",
      "--field=Description:TXT", DESC_DEFAULT,
    ],
    { encoding: "utf8" }
  );

  if (result.status !== 0) {
    console.error("Cancelled.");
    process.exit(1);
  }

  // Write description (field 16, multiline TXT) to a temp file to avoid:
  //   - pipe-separator ambiguity if description contains |
  //   - literal \n from yad's single-quote escaping of newlines
  const { mkdtempSync, readFileSync: rfs, rmSync } = require("fs");
  const { tmpdir } = require("os");
  const tmp = mkdtempSync(`${tmpdir()}/tkt-`);
  const descFile = `${tmp}/desc`;

  const evalResult = spawnSync(
    "bash",
    ["-c", [
      `eval "set -- ${result.stdout.trim()}"`,
      // fields 1-15 pipe-separated (safe — none are multiline)
      `echo "$1|$2|$3|$4|$5|$6|$7|$8|$9|\${10}|\${11}|\${12}|\${13}|\${14}|\${15}"`,
      // field 16 (description) written to file; %b interprets \n \t etc from yad's quoting
      `printf '%b' "\${16}" > ${descFile}`,
    ].join("; ")],
    { encoding: "utf8" }
  );

  const parts = evalResult.stdout.trim().split("|");
  const description = rfs(descFile, "utf8");
  rmSync(tmp, { recursive: true });

  return {
    title: parts[0], reporter: parts[1], component: parts[2],
    severity: parts[3], priority: parts[4], type: parts[5],
    environment: parts[6], affected_version: parts[7], date_observed: parts[8],
    assignee: parts[9], labels: parts[10],
    reproducible: parts[11], repro_rate: parts[12],
    screenshot: parts[13], logfile: parts[14], description,
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function parseFlags(args: string[]): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i];
      const val = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : undefined;
      result[key] = val;
    }
  }
  return result;
}

function splitList(s: string): string[] {
  return s.split(",").map((x) => x.trim()).filter(Boolean);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function boolVal(v: string | boolean | undefined, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  if (typeof v === "boolean") return v;
  return v.toUpperCase() === "TRUE";
}
