import type { ChangeRow, ListItem, LogEntry, Ticket } from "./tickets";

// Human-readable output. Not part of the contract: agents and scripts use --json.

const short = (iso: string) => iso.replace("T", " ").slice(0, 16);
const where = (branches: string[]) => (branches.length ? branches.join(", ") : "nowhere");

export function renderTicket(t: Ticket): string {
  const f = t.fields;
  const line = (pairs: [string, string][]) => pairs.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("   ");
  const out = [
    `${t.id}  ${f.title}`,
    line([["status", f.status!], ["assignee", f.assignee!], ["priority", f.priority!], ["severity", f.severity!]]),
    line([["type", f.type!], ["component", f.component!], ["environment", f.environment ?? ""], ["version", f.affected_version ?? ""]]),
    line([["labels", t.sets.labels!.join(", ")], ["depends on", t.sets.depends_on!.join(", ")]]),
    line([["reporter", t.reporter], ["created", short(t.created_at)], ["updated", short(t.updated_at)], ["rev", String(t.rev)]]),
  ].filter(Boolean);

  for (const [field, alts] of Object.entries(t.conflicts)) {
    out.push(`⚠ ${field} is conflicted: ` + alts.map((a) => `"${a.value}" (${a.actor}, on ${where(a.branches)})`).join(" | ") +
      `. Any new write of ${field} resolves it.`);
  }
  const pending = Object.entries(t.written_by).filter(([, p]) => !p.here);
  if (pending.length) {
    out.push("⎇ not merged into this checkout yet: " +
      pending.map(([field, p]) => `${field}=${JSON.stringify(field === "description" ? "…" : t.fields[field])} (${p.actor}, on ${where(p.branches)})`).join(", "));
  }
  for (const w of t.warnings) out.push(`! ${w}`);
  if (t.fields.description) out.push("", t.fields.description.trimEnd());
  if (t.comments.length) {
    out.push("", `--- ${t.comments.length} comment(s) ---`);
    for (const c of t.comments) {
      out.push("", `${short(c.at)}  ${c.actor}${c.here ? "" : `  [on ${where(c.branches)}]`}`, ...c.body.trimEnd().split("\n").map((l) => `  ${l}`));
    }
  }
  return out.join("\n");
}

export function renderList(items: ListItem[]): string {
  if (!items.length) return "No tickets found.";
  const cols: [string, number, (t: ListItem) => string][] = [
    ["", 2, (t) => (t.conflicts.length ? "⚠" : "") + (t.unmerged ? "⎇" : "")],
    ["ID", 17, (t) => t.id],
    ["Title", 38, (t) => t.fields.title ?? ""],
    ["Type", 10, (t) => t.fields.type ?? ""],
    ["Status", 12, (t) => t.fields.status ?? ""],
    ["Sev", 9, (t) => t.fields.severity ?? ""],
    ["Pri", 4, (t) => t.fields.priority ?? ""],
    ["Component", 12, (t) => t.fields.component ?? ""],
    ["Assignee", 14, (t) => t.fields.assignee ?? ""],
  ];
  const pad = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w));
  const rows = [cols.map(([h, w]) => pad(h, w)).join("  ").trimEnd(), "-".repeat(cols.reduce((a, [, w]) => a + w + 2, 0))];
  for (const t of items) rows.push(cols.map(([, w, f]) => pad(f(t), w)).join("  ").trimEnd());
  const marks = items.some((t) => t.conflicts.length || t.unmerged) ? "   (⚠ conflicted, ⎇ changes not merged here)" : "";
  return `${rows.join("\n")}\n\n${items.length} ticket(s)${marks}`;
}

export function renderLog(entries: LogEntry[]): string {
  return entries.map((e) => {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(e.set)) parts.push(`${k}=${JSON.stringify(v)}`);
    for (const [k, xs] of Object.entries(e.add)) for (const x of xs) parts.push(`+${k}:${x}`);
    for (const [k, xs] of Object.entries(e.remove)) for (const x of xs) parts.push(`-${k}:${x}`);
    if (e.body_is) parts.push(`${e.body_is} rewritten`);
    const head = `${short(e.at)}  ${e.actor.padEnd(14)} ${e.op.padEnd(8)} ${parts.join(" ")}${e.here ? "" : `   [on ${where(e.branches)}]`}`;
    const body = e.body && !e.body_is ? "\n" + e.body.trimEnd().split("\n").map((l) => `    ${l}`).join("\n") : "";
    return head.trimEnd() + body;
  }).join("\n");
}

export function renderChanges(rows: ChangeRow[], cursor: string, reset: boolean): string {
  if (reset) return `The index was rebuilt since that cursor. Re-read the tickets you care about.\ncursor: ${cursor}`;
  const lines = rows.length ? rows.map((r) =>
    `${r.seq}\t${short(r.at)}\t${r.ticket}\t${r.kind === "remove" ? "left the live view: " : ""}${r.actor ?? "?"} ${r.op ?? ""}${r.branch ? `\t[${r.branch}]` : ""}`) : ["(no changes)"];
  return `${lines.join("\n")}\ncursor: ${cursor}`;
}

/**
 * A ticket as a file in .tickets/.view/ (docs/tkt-v2-spec.md §5): a
 * read-only cache for agents that read files. Its rev is valid for --if-rev.
 * `here` flags are relative to the checkout the file is written into.
 */
export function renderViewFile(t: Ticket, heads: string[], renderedAt: string): string {
  const cell = (s: string) => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const rows: [string, string][] = [];
  for (const [k, v] of Object.entries(t.fields)) if (k !== "title" && k !== "description" && v) rows.push([k, v]);
  for (const [k, xs] of Object.entries(t.sets)) if (xs.length) rows.push([k, xs.join(", ")]);
  rows.push(["created", t.created_at], ["updated", t.updated_at]);

  const out = [
    "---",
    `id: ${t.id}`,
    `rev: ${t.rev}`,
    `heads: [${heads.join(", ")}]`,
    `rendered_at: ${renderedAt}`,
    "---",
    `> Read-only cache of the live ticket view; it may be stale. Act with: tkt update ${t.id} --if-rev ${t.rev}`,
    "",
    `# ${t.fields.title || "(untitled)"}`,
    "",
    "| Field | Value |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${cell(v)} |`),
  ];
  const conflicts = Object.entries(t.conflicts);
  if (conflicts.length) {
    out.push("", "## Conflicts", "");
    for (const [f, alts] of conflicts) {
      out.push(`- **${f}**: ` + alts.map((a) => `${JSON.stringify(a.value)} (${a.actor}, on ${where(a.branches)})`).join(" · ") +
        `. Any new write of ${f} resolves it.`);
    }
  }
  const pending = Object.entries(t.written_by).filter(([, p]) => !p.here);
  if (pending.length) {
    out.push("", "## Not merged into this checkout yet", "");
    for (const [f, p] of pending) {
      out.push(`- ${f}${f === "description" ? "" : ` = ${JSON.stringify(t.fields[f])}`} (${p.actor}, on ${where(p.branches)})`);
    }
  }
  if (t.warnings.length) out.push("", "## Warnings", "", ...t.warnings.map((w) => `- ${w}`));
  if (t.fields.description) out.push("", "## Description", "", t.fields.description.trimEnd());
  if (t.comments.length) {
    out.push("", `## Comments (${t.comments.length})`);
    for (const c of t.comments) {
      out.push("", `**${short(c.at)} · ${c.actor}**${c.here ? "" : ` (on ${where(c.branches)}, not merged here)`}`, "", c.body.trimEnd());
    }
  }
  return out.join("\n") + "\n";
}
