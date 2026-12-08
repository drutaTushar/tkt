import yaml from "js-yaml";
import type { Ticket, Comment } from "./schema";

// ── Format ────────────────────────────────────────────────────────────────
//
//   ---
//   <frontmatter: YAML, one key per line, fixed order>
//   ---
//
//   <description>
//
//   ---
//   ### Comment — <author> — <ISO timestamp>
//
//   <body>
//
// A line matching COMMENT_HEADER at column 0 is always a comment boundary.
// Content lines that would look like one are escaped with a leading "\" on
// write and unescaped on read, so description and comment bodies may contain
// anything ("---", headings, pasted tickets) and still round-trip exactly.

const COMMENT_HEADER = /^### Comment — (.+) — (\S+)[ \t]*$/;
const COMMENT_LIKE = /^\\*### Comment — /;
const ESCAPED_COMMENT_LIKE = /^\\+### Comment — /;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const KNOWN_KEYS = new Set([
  "id", "title", "type", "status", "severity", "priority", "component", "labels",
  "reporter", "assignee", "reproducible", "repro_rate", "environment",
  "affected_version", "date_observed", "screenshot", "logfile",
  "created_at", "updated_at", "rev",
]);

// ── Serialize ─────────────────────────────────────────────────────────────

export function serialize(t: Ticket): string {
  const fm = [
    "---",
    `id: ${rawIf(t.id, ID_RE)}`,
    `title: ${str(t.title, true)}`,
    `type: ${str(t.type)}`,
    `status: ${str(t.status)}`,
    `severity: ${str(t.severity)}`,
    `priority: ${str(t.priority)}`,
    `component: ${str(t.component)}`,
    `labels: [${t.labels.map((l) => l.trim()).filter(Boolean).map(flowItem).join(", ")}]`,
    `reporter: ${str(t.reporter)}`,
    `assignee: ${str(t.assignee)}`,
    `reproducible: ${t.reproducible ? "true" : "false"}`,
    `repro_rate: ${Number.isFinite(t.repro_rate) ? t.repro_rate : 0}`,
    `environment: ${str(t.environment)}`,
    `affected_version: ${str(t.affected_version, true)}`,
    `date_observed: ${rawIf(t.date_observed, DATE_RE)}`,
    `screenshot: ${str(t.screenshot)}`,
    `logfile: ${str(t.logfile)}`,
    `created_at: ${rawIf(t.created_at, TS_RE)}`,
    `updated_at: ${rawIf(t.updated_at, TS_RE)}`,
    `rev: ${Math.max(0, Math.trunc(t.rev || 0))}`,
    ...Object.entries(t.extra ?? {}).map(([k, v]) => extraLine(k, v)),
    "---",
  ].join("\n");

  const description = escapeBody(normText(t.description));
  const comments = t.comments
    .map((c) =>
      `---\n### Comment — ${oneLine(c.author) || "unknown"} — ${oneLine(c.created_at).replace(/\s/g, "") || "-"}\n\n` +
      escapeBody(normText(c.body)))
    .join("\n\n");

  return `${fm}\n\n${description}${comments ? "\n\n" + comments : ""}\n`;
}

/** YAML scalar for a string value. Plain when unambiguous, JSON-quoted otherwise. */
function str(s: string | undefined | null, quoteEmpty = false): string {
  const v = s ?? "";
  if (v === "") return quoteEmpty ? '""' : "";
  return needsQuote(v) ? quote(v) : v;
}

function rawIf(s: string, re: RegExp): string {
  return re.test(s ?? "") ? s : str(s);
}

function flowItem(s: string): string {
  return needsQuote(s) || /[,\[\]{}]/.test(s) ? quote(s) : s;
}

function quote(s: string): string {
  // A JSON string is a valid YAML double-quoted scalar. Escape the line/paragraph
  // separators too, since YAML treats them as line breaks.
  return JSON.stringify(s).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function needsQuote(s: string): boolean {
  return (
    /[:#\[\]{}&*!|>'"%@`,]/.test(s) ||                       // YAML indicators (pre-existing rule)
    /[\x00-\x1f\x7f\u2028\u2029\ufeff]/.test(s) ||            // control chars, newlines, tabs, BOM
    /^\s|\s$/.test(s) ||                                       // leading/trailing whitespace
    /^[-?]/.test(s) ||                                         // sequence / complex-key indicators
    /^(?:true|false|yes|no|on|off|y|n|null|~)$/i.test(s) ||    // would be read as bool/null
    /^[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(s) || // would be read as a number
    /^(?:0x[0-9a-f]+|0o[0-7]+|[-+]?\.(?:inf|nan))$/i.test(s) ||
    /^\d{4}-\d\d?-\d\d?(?:[Tt\s]|$)/.test(s)                  // would be read as a date
  );
}

function extraLine(key: string, value: unknown): string {
  if (/^\w+$/.test(key) && (value === null || value === undefined)) return `${key}: `;
  if (/^\w+$/.test(key) && typeof value === "string") return `${key}: ${str(value, true)}`;
  return yaml.dump({ [key]: value }, { lineWidth: -1, flowLevel: 1 }).trimEnd();
}

function oneLine(s: string | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Drop leading blank lines and trailing whitespace; keep everything else exact. */
function normText(s: string | undefined): string {
  return (s ?? "").replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

function escapeBody(s: string): string {
  return s.split("\n").map((l) => (COMMENT_LIKE.test(l) ? "\\" + l : l)).join("\n");
}

function unescapeBody(s: string): string {
  return s.split("\n").map((l) => (ESCAPED_COMMENT_LIKE.test(l) ? l.slice(1) : l)).join("\n");
}

// ── Parse ─────────────────────────────────────────────────────────────────

export function parse(input: string): Ticket {
  const raw = input.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const m = raw.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/);
  if (!m) throw new Error("Invalid ticket file: missing frontmatter");

  const warnings: string[] = [];
  const fm = readFrontmatter(m[1]!, warnings);
  const { description, comments } = readBody(m[2] ?? "");

  const s = (k: string) => repairQuotes(k, toStr(fm[k]), warnings);

  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fm)) if (!KNOWN_KEYS.has(k)) extra[k] = v;

  const ticket: Ticket = {
    id: s("id"),
    title: s("title"),
    type: s("type"),
    status: s("status"),
    severity: s("severity"),
    priority: s("priority"),
    component: s("component"),
    labels: toList(fm.labels),
    reporter: s("reporter"),
    assignee: s("assignee"),
    reproducible: /^(?:true|yes|on|1)$/i.test(toStr(fm.reproducible)),
    repro_rate: finiteOr(Number(toStr(fm.repro_rate) || 0), 0),
    environment: s("environment"),
    affected_version: s("affected_version"),
    date_observed: s("date_observed"),
    screenshot: s("screenshot"),
    logfile: s("logfile"),
    description,
    created_at: s("created_at"),
    updated_at: s("updated_at"),
    rev: Math.max(0, parseInt(toStr(fm.rev), 10) || 0),
    extra,
    comments,
  };
  if (!ticket.id) throw new Error("Invalid ticket file: frontmatter has no id");
  if (warnings.length) ticket.warnings = warnings;
  return ticket;
}

function readFrontmatter(text: string, warnings: string[]): Record<string, unknown> {
  try {
    // FAILSAFE: every scalar stays a string ("2.10" must not become 2.1).
    const doc = yaml.load(text, { schema: yaml.FAILSAFE_SCHEMA });
    if (doc && typeof doc === "object" && !Array.isArray(doc)) return doc as Record<string, unknown>;
    throw new Error("frontmatter is not a mapping");
  } catch (e: any) {
    warnings.push(`frontmatter is not valid YAML (${String(e.message).split("\n")[0]}); parsed leniently — the next tkt write will rewrite it cleanly`);
    return readLegacyFrontmatter(text);
  }
}

/** Line-based fallback for files written by old tkt versions (unescaped backslashes, etc). */
function readLegacyFrontmatter(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2]!.trim();
    // Undo old tkt quoting, possibly applied several times: "…" with only \" escaped.
    while (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"');
    out[m[1]!] = v;
  }
  return out;
}

/** Old tkt re-quoted "" on every write, producing values made only of quotes/backslashes. */
function repairQuotes(key: string, v: string, warnings: string[]): string {
  if (v && /^["\\]+$/.test(v)) {
    warnings.push(`${key} contained only quote characters (corruption from an older tkt) — read as empty`);
    return "";
  }
  return v;
}

function readBody(body: string): { description: string; comments: Comment[] } {
  const lines = body.split("\n");
  const headers: number[] = [];
  lines.forEach((l, i) => { if (COMMENT_HEADER.test(l)) headers.push(i); });

  // The "---" line directly above a header belongs to the delimiter.
  const segEnd = (h: number) => (h > 0 && lines[h - 1]!.trim() === "---" ? h - 1 : h);
  const text = (from: number, to: number) => normText(unescapeBody(lines.slice(from, to).join("\n")));

  const description = text(0, headers.length ? segEnd(headers[0]!) : lines.length);
  const comments = headers.map((h, j): Comment => {
    const [, author = "", ts = ""] = lines[h]!.match(COMMENT_HEADER)!;
    const end = j + 1 < headers.length ? segEnd(headers[j + 1]!) : lines.length;
    return { author: author.trim(), created_at: ts, body: text(h + 1, end) };
  });
  return { description, comments };
}

function toStr(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(toStr).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function toList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(toStr).map((x) => x.trim()).filter(Boolean);
  const s = toStr(v).trim();
  if (!s) return [];
  return s.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
}

function finiteOr(n: number, d: number): number {
  return Number.isFinite(n) ? n : d;
}
