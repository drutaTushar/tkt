import type { Ticket, Comment } from "./schema";

export function serialize(ticket: Ticket): string {
  const fm = [
    "---",
    `id: ${ticket.id}`,
    `title: ${yamlStr(ticket.title)}`,
    `type: ${ticket.type}`,
    `status: ${ticket.status}`,
    `severity: ${ticket.severity}`,
    `priority: ${ticket.priority}`,
    `component: ${ticket.component}`,
    `labels: [${ticket.labels.join(", ")}]`,
    `reporter: ${ticket.reporter}`,
    `assignee: ${ticket.assignee}`,
    `reproducible: ${ticket.reproducible}`,
    `repro_rate: ${ticket.repro_rate}`,
    `environment: ${ticket.environment}`,
    `affected_version: ${yamlStr(ticket.affected_version)}`,
    `date_observed: ${ticket.date_observed}`,
    `screenshot: ${ticket.screenshot}`,
    `logfile: ${ticket.logfile}`,
    `created_at: ${ticket.created_at}`,
    `updated_at: ${ticket.updated_at}`,
    "---",
  ].join("\n");

  const comments = ticket.comments
    .map((c) => `---\n### Comment — ${c.author} — ${c.created_at}\n\n${c.body}`)
    .join("\n\n");

  return `${fm}\n\n${ticket.description}${comments ? "\n\n" + comments : ""}\n`;
}

export function parse(raw: string): Ticket {
  const fmMatch = raw.match(/^---\n([\s\S]+?)\n---\n([\s\S]*)$/);
  if (!fmMatch) throw new Error("Invalid ticket file: missing frontmatter");

  const fm = parseFrontmatter(fmMatch[1]);
  const body = fmMatch[2];

  // split body from comments (separated by \n---\n)
  const parts = body.split(/\n---\n/);
  const description = parts[0].trim();
  const comments: Comment[] = parts.slice(1).map(parseComment).filter(Boolean) as Comment[];

  return {
    id: fm.id,
    title: fm.title,
    type: fm.type,
    status: fm.status,
    severity: fm.severity,
    priority: fm.priority,
    component: fm.component,
    labels: parseList(fm.labels),
    reporter: fm.reporter ?? "",
    assignee: fm.assignee ?? "",
    reproducible: fm.reproducible === "true" || fm.reproducible === true,
    repro_rate: Number(fm.repro_rate ?? 0),
    environment: fm.environment ?? "",
    affected_version: fm.affected_version ?? "",
    date_observed: fm.date_observed ?? "",
    screenshot: fm.screenshot ?? "",
    logfile: fm.logfile ?? "",
    description,
    created_at: fm.created_at,
    updated_at: fm.updated_at,
    comments,
  };
}

function parseFrontmatter(text: string): Record<string, any> {
  const result: Record<string, any> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (!m) continue;
    result[m[1]] = m[2].trim();
  }
  return result;
}

function parseList(raw: string): string[] {
  if (!raw) return [];
  return raw
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseComment(block: string): Comment | null {
  const headerMatch = block.match(/^### Comment — (.+?) — (.+?)\n\n([\s\S]*)$/);
  if (!headerMatch) return null;
  return {
    author: headerMatch[1].trim(),
    body: headerMatch[3].trim(),
    created_at: headerMatch[2].trim(),
  };
}

function yamlStr(s: string): string {
  if (!s) return '""';
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s) || s.includes("\n")) {
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  return s;
}
