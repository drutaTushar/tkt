import { join } from "path";
import { existsSync, readFileSync, readdirSync } from "fs";
import { findRoot, loadConfig } from "../config";
import { openDb } from "../db";

export function cmdReport(args: string[]) {
  const flags = parseFlags(args);
  const template = flags["--template"] ?? "summary";
  const root = findRoot();
  const cfg = loadConfig(root);
  const db = openDb(join(root, ".tickets"));
  const templatesDir = join(root, ".tickets", "templates");
  const now = new Date();

  const sqlFile = join(templatesDir, `${template}.sql`);
  const mdFile = join(templatesDir, `${template}.md`);

  if (!existsSync(sqlFile) || !existsSync(mdFile)) {
    const available = readdirSync(templatesDir)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.replace(".sql", ""));
    console.error(`Template "${template}" not found. Available: ${available.join(", ")}`);
    process.exit(1);
  }

  const sqlRaw = readFileSync(sqlFile, "utf8");
  const mdTemplate = readFileSync(mdFile, "utf8");

  // Parse named sections: -- @section: name\n<sql>
  const sections = parseSections(sqlRaw);

  // Built-in variables always available
  const vars: Record<string, string> = {
    date: now.toISOString().slice(0, 10),
    "project.name": cfg.project.name,
    "project.repo": cfg.project.repo,
    ...Object.fromEntries(Object.entries(flags).map(([k, v]) => [k.replace(/^--/, ""), v ?? ""])),
  };

  // Run each section's SQL and render results
  for (const [name, sql] of Object.entries(sections)) {
    const resolvedSql = interpolate(sql, vars);
    try {
      const rows = db.query(resolvedSql).all() as any[];
      vars[name] = rows.length === 0 ? "_None_" : renderTable(rows);
    } catch (e: any) {
      console.error(`SQL error in section "${name}": ${e.message}`);
      process.exit(1);
    }
  }

  console.log(interpolate(mdTemplate, vars));
}

function parseSections(sql: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const parts = sql.split(/^--\s*@section:\s*/m);

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const newline = trimmed.indexOf("\n");
    if (newline === -1) continue;
    const name = trimmed.slice(0, newline).trim();
    const body = trimmed.slice(newline + 1).trim();
    if (name && body) sections[name] = body;
  }

  return sections;
}

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_, key) => vars[key.trim()] ?? `{{${key}}}`);
}

function renderTable(rows: any[]): string {
  if (rows.length === 0) return "_None_";
  const keys = Object.keys(rows[0]);
  const header = `| ${keys.join(" | ")} |`;
  const divider = `| ${keys.map(() => "---").join(" | ")} |`;
  const body = rows.map((r) => `| ${keys.map((k) => String(r[k] ?? "")).join(" | ")} |`).join("\n");
  return [header, divider, body].join("\n");
}

function parseFlags(args: string[]): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const val = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "";
      result[args[i - (val ? 1 : 0)]] = val;
    }
  }
  return result;
}
