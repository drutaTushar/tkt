import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { TktError } from "./errors";
import type { Scope } from "./ledger/ledger";
import { warn } from "./out";
import { snapshot } from "./snapshot";
import type { Tickets } from "./tickets";
// @ts-ignore: text imports, embedded in the compiled binary
import ACTIVITY_SQL from "./reports/activity.sql" with { type: "text" };
// @ts-ignore
import ACTIVITY_MD from "./reports/activity.md" with { type: "text" };
// @ts-ignore
import SUMMARY_SQL from "./reports/summary.sql" with { type: "text" };
// @ts-ignore
import SUMMARY_MD from "./reports/summary.md" with { type: "text" };
// @ts-ignore
import WEEKLY_SQL from "./reports/weekly.sql" with { type: "text" };
// @ts-ignore
import WEEKLY_MD from "./reports/weekly.md" with { type: "text" };
// @ts-ignore
import COMPONENT_SQL from "./reports/component.sql" with { type: "text" };
// @ts-ignore
import COMPONENT_MD from "./reports/component.md" with { type: "text" };
// @ts-ignore
import WORKSTREAMS_SQL from "./reports/workstreams.sql" with { type: "text" };
// @ts-ignore
import WORKSTREAMS_MD from "./reports/workstreams.md" with { type: "text" };

// Reports (docs/tkt-v2-spec.md §7): a template is a pair of files, <name>.sql
// and <name>.md. The SQL file declares its parameters (`-- @param: by = day | week`)
// and named queries (`-- @section: name`); the Markdown file places each
// section's result with {{name}}. One run gives the same report to agents
// (tkt report --json, GET api/reports/<name>: the rows) and to people (the
// Markdown, and the web interface's Reports page).
//
// The built-in templates are embedded in the binary from src/reports/. A
// project adds its own, or replaces a built-in one, in .tickets/templates/.

const BUILT_IN: Record<string, { sql: string; md: string }> = {
  activity: { sql: ACTIVITY_SQL, md: ACTIVITY_MD },
  summary: { sql: SUMMARY_SQL, md: SUMMARY_MD },
  weekly: { sql: WEEKLY_SQL, md: WEEKLY_MD },
  component: { sql: COMPONENT_SQL, md: COMPONENT_MD },
  workstreams: { sql: WORKSTREAMS_SQL, md: WORKSTREAMS_MD },
};

/** sha256 of the template files earlier tkt installers copied into projects: an untouched copy is not a customization. */
const SHIPPED_BEFORE = new Set([
  "df7e3d1106886121b1b8ed1204f8f571efb5f54bfd2c4ccf87dc23a60deffff7", "6fafa4f7acb988c52445cc7bb216604163d0bf2b7c477784d7380dd7909b712a",
  "c85e4384292ef7d9ae1f1718087c21aaa093555e9a25477c6bed880cd8a0d483", "bebbc52006bd1214e818d71f3b648bec00b7f0a1afba53835733f486ad1a92d3",
  "85fdaf927f3d0df1e02d70f5f527a3506609c0f0aaa82bcc8e85dff0e26fee4f", "df26558aad1ae834fd548b8b169a14cda7f32fdae3bcb4b45c9296ca75dde48f",
]);

/** A parameter: no default means it must be given; choices restrict it; a numeric default makes it a whole number. */
export interface Param { name: string; default: string; choices: string[] }
export interface Template { name: string; source: "built-in" | "project"; sql: string; md: string; params: Param[] }
export type Block = { text: string } | { section: string };
export interface Report {
  template: string; source: Template["source"]; title: string; scope: Scope; generated_at: string;
  params: (Param & { value: string })[];
  sections: Record<string, Record<string, unknown>[]>;
  layout: Block[];
  markdown: string;
}
export interface TemplateInfo { template: string; source: Template["source"]; title: string; params: Param[] }

const NAME = /^[\w-]+$/;

/** Every template's name: the built-in ones, then the project's own. */
function names(root: string): string[] {
  let own: string[] = [];
  try { own = readdirSync(join(root, ".tickets", "templates")).filter((f) => /\.(sql|md)$/.test(f)).map((f) => f.replace(/\.(sql|md)$/, "")); } catch {}
  return [...new Set([...Object.keys(BUILT_IN), ...own.filter((n) => NAME.test(n)).sort()])];
}

export function template(root: string, name: string): Template {
  if (!NAME.test(name)) throw new TktError(`Invalid template name "${name}"`);
  const dir = join(root, ".tickets", "templates");
  const sqlFile = join(dir, `${name}.sql`), mdFile = join(dir, `${name}.md`);
  const hasSql = existsSync(sqlFile), hasMd = existsSync(mdFile);
  const built = BUILT_IN[name];
  if (hasSql !== hasMd) throw new TktError(`.tickets/templates/${name}.${hasSql ? "sql" : "md"} has no ${name}.${hasSql ? "md" : "sql"}: a template is both files.`);
  if (hasSql) {
    const sql = readFileSync(sqlFile, "utf8"), md = readFileSync(mdFile, "utf8");
    const untouched = (SHIPPED_BEFORE.has(sha(sql)) && SHIPPED_BEFORE.has(sha(md))) || (built && built.sql === sql && built.md === md);
    if (!built || !untouched) return { name, source: "project", sql, md, params: parseParams(sql) };
  }
  if (!built) {
    throw new TktError(`Template "${name}" not found. Available: ${names(root).join(", ")}`);
  }
  return { name, source: "built-in", sql: built.sql, md: built.md, params: parseParams(built.sql) };
}

/** The templates with their parameters; one that cannot be read is left out with a warning (running it names the problem). */
export function catalog(t: Tickets): TemplateInfo[] {
  const vars = builtins(t);
  return names(t.root).flatMap((n) => {
    let x: Template;
    try { x = template(t.root, n); } catch (e: any) { warn(e.message); return []; }
    const defaults = Object.fromEntries(x.params.filter((p) => p.default).map((p) => [p.name, p.default]));
    return [{ template: x.name, source: x.source, params: x.params, title: titleOf(x.md, { ...vars, ...defaults }) }];
  });
}

/**
 * Run a template. `values` are the caller's variables (command-line flags,
 * query parameters): every one is available as {{name}}, and declared
 * parameters are checked and get their defaults.
 */
export function run(t: Tickets, name: string, values: Record<string, string>, scope: Scope): Report {
  const tpl = template(t.root, name);
  const params = tpl.params.map((p) => ({ ...p, value: paramValue(tpl.name, p, values) }));
  const vars: Record<string, string> = { ...builtins(t) };
  for (const [k, v] of Object.entries(values)) vars[k] = vars[k.replace(/-/g, "_")] = v;
  for (const p of params) vars[p.name] = p.value;

  const db = snapshot(t, scope);
  const sections: Report["sections"] = {};
  const tables: Record<string, string> = {};
  for (const [section, sql] of Object.entries(parseSections(tpl.sql))) {
    // Values land inside SQL string literals ('{{component}}'): escape quotes.
    const resolved = interpolate(sql, vars, (v) => v.replace(/'/g, "''"));
    try {
      sections[section] = db.query(resolved).all() as Record<string, unknown>[];
    } catch (e: any) {
      throw new TktError(`Template "${tpl.name}", section "${section}": SQL error: ${e.message}`);
    }
    tables[section] = renderTable(sections[section]!);
  }
  db.close();

  return {
    template: tpl.name, source: tpl.source, title: titleOf(tpl.md, vars), scope, generated_at: new Date().toISOString(),
    params, sections, layout: layoutOf(tpl.md, vars, sections), markdown: interpolate(tpl.md, { ...vars, ...tables }),
  };
}

// ── Template text ─────────────────────────────────────────────────────────

/** `-- @param: name`, `-- @param: name = default`, `-- @param: name = a | b` (choices; the first is the default). */
function parseParams(sql: string): Param[] {
  const params: Param[] = [];
  for (const m of sql.matchAll(/^--\s*@param:\s*([\w.-]+)\s*(?:=\s*(.*?))?\s*$/gm)) {
    const choices = (m[2] ?? "").includes("|") ? m[2]!.split("|").map((c) => c.trim()).filter(Boolean) : [];
    params.push({ name: m[1]!, default: choices[0] ?? (m[2] ?? "").trim(), choices });
  }
  return params;
}

function paramValue(template: string, p: Param, values: Record<string, string>): string {
  const v = (values[p.name] ?? values[p.name.replace(/_/g, "-")] ?? "").trim() || p.default;
  if (!v) throw new TktError(`Report "${template}" needs --${p.name} <value>.`);
  if (p.choices.length) {
    const c = p.choices.find((x) => x.toLowerCase() === v.toLowerCase());
    if (!c) throw new TktError(`--${p.name} expects ${p.choices.join(" or ")}, got "${v}"`);
    return c;
  }
  if (/^\d+$/.test(p.default) && !/^\d+$/.test(v)) throw new TktError(`--${p.name} expects a whole number, got "${v}"`);
  return v;
}

/** `-- @section: name` starts a query; anything before the first one (comments, @param lines) is not a section. */
function parseSections(sql: string): Record<string, string> {
  const sections: Record<string, string> = {};
  for (const part of sql.split(/^--\s*@section:\s*/m).slice(1)) {
    const newline = part.indexOf("\n");
    if (newline === -1) continue;
    const name = part.slice(0, newline).trim();
    const body = part.slice(newline + 1).trim();
    if (name && body) sections[name] = body;
  }
  return sections;
}

function builtins(t: Tickets): Record<string, string> {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, "project.name": t.cfg.project.name, "project.repo": t.cfg.project.repo };
}

function interpolate(template: string, vars: Record<string, string>, escape = (v: string) => v): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (m, key) => {
    const v = vars[key.trim()];
    return v === undefined ? m : escape(v);
  });
}

function titleOf(md: string, vars: Record<string, string>): string {
  const line = md.split(/\r?\n/).find((l) => /^#\s/.test(l));
  return line ? interpolate(line.replace(/^#\s+/, ""), vars).trim() : "";
}

/** The Markdown file as blocks: text (variables filled in) and the sections that stand on a line of their own. */
function layoutOf(md: string, vars: Record<string, string>, sections: Report["sections"]): Block[] {
  const blocks: Block[] = [];
  let text: string[] = [];
  const flush = () => {
    const s = text.join("\n").trim();
    if (s) blocks.push({ text: interpolate(s, vars) });
    text = [];
  };
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/.exec(line);
    if (m && sections[m[1]!]) { flush(); blocks.push({ section: m[1]! }); } else text.push(line);
  }
  flush();
  return blocks;
}

export function renderTable(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "_None_";
  const keys = Object.keys(rows[0]!);
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  return [
    `| ${keys.join(" | ")} |`,
    `| ${keys.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${keys.map((k) => cell(r[k])).join(" | ")} |`),
  ].join("\n");
}

function sha(s: string): string {
  return new Bun.CryptoHasher("sha256").update(s).digest("hex");
}
