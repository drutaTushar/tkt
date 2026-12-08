import { join } from "path";
import { existsSync, readFileSync, readdirSync } from "fs";
import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { snapshot } from "../snapshot";
import { Tickets } from "../tickets";

export function cmdReport(args: string[]) {
  const flags = parseFlags(args); // free-form: every --flag becomes a {{flag}} variable
  const template = flags.get("template") || "summary";
  if (!/^[\w-]+$/.test(template)) throw new TktError(`Invalid template name "${template}"`);
  const t = Tickets.open();
  const { root, cfg } = t;
  const db = snapshot(t, flags.has("branch") ? "branch" : "live");
  const templatesDir = join(root, ".tickets", "templates");
  const now = new Date();

  const sqlFile = join(templatesDir, `${template}.sql`);
  const mdFile = join(templatesDir, `${template}.md`);

  if (!existsSync(sqlFile) || !existsSync(mdFile)) {
    const available = readdirSync(templatesDir)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.replace(".sql", ""));
    throw new TktError(`Template "${template}" not found. Available: ${available.join(", ")}`);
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
    // --my-flag and --my_flag are both reachable as {{my-flag}} and {{my_flag}}
    ...Object.fromEntries(flags.names().flatMap((k) => {
      const v = flags.get(k) ?? "";
      return [[k, v], [k.replace(/-/g, "_"), v]];
    })),
  };

  // Run each section's SQL and render results
  for (const [name, sql] of Object.entries(sections)) {
    // Values land inside SQL string literals ('{{component}}'): escape quotes.
    const resolvedSql = interpolate(sql, vars, (v) => v.replace(/'/g, "''"));
    try {
      const rows = db.query(resolvedSql).all() as any[];
      vars[name] = rows.length === 0 ? "_None_" : renderTable(rows);
    } catch (e: any) {
      throw new TktError(`SQL error in section "${name}": ${e.message}`);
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

function interpolate(template: string, vars: Record<string, string>, escape = (v: string) => v): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (m, key) => {
    const v = vars[key.trim()];
    return v === undefined ? m : escape(v);
  });
}

function renderTable(rows: any[]): string {
  if (rows.length === 0) return "_None_";
  const keys = Object.keys(rows[0]);
  const header = `| ${keys.join(" | ")} |`;
  const divider = `| ${keys.map(() => "---").join(" | ")} |`;
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const body = rows.map((r) => `| ${keys.map((k) => cell(r[k])).join(" | ")} |`).join("\n");
  return [header, divider, body].join("\n");
}
