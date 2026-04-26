import { join } from "path";
import { findRoot, loadConfig } from "../config";
import { openDb } from "../db";

export function cmdReport(args: string[]) {
  const flags = parseFlags(args);
  const template = flags["--template"] ?? "summary";
  const root = findRoot();
  const cfg = loadConfig(root);
  const db = openDb(join(root, ".tickets"));
  const now = new Date();

  if (template === "summary") reportSummary(db, cfg, now);
  else if (template === "weekly") reportWeekly(db, cfg, now);
  else if (template === "component") reportByComponent(db, cfg, flags["--component"] ?? "");
  else { console.error(`Unknown template: ${template}. Available: summary, weekly, component`); process.exit(1); }
}

function reportSummary(db: any, cfg: any, now: Date) {
  const total = (db.query("SELECT COUNT(*) as n FROM tickets").get() as any).n;
  const open = (db.query("SELECT COUNT(*) as n FROM tickets WHERE status='open'").get() as any).n;
  const inProgress = (db.query("SELECT COUNT(*) as n FROM tickets WHERE status='in-progress'").get() as any).n;
  const closed = (db.query("SELECT COUNT(*) as n FROM tickets WHERE status='closed'").get() as any).n;

  const critical = db.query("SELECT id,title,component,assignee FROM tickets WHERE status='open' AND (severity='Blocker' OR severity='Critical') ORDER BY priority").all() as any[];

  console.log(`# ${cfg.project.name} — Ticket Summary`);
  console.log(`\n_Generated ${now.toISOString().slice(0, 10)}_\n`);
  console.log(`## Status\n`);
  console.log(`| Status | Count |`);
  console.log(`|---|---|`);
  console.log(`| Open | ${open} |`);
  console.log(`| In Progress | ${inProgress} |`);
  console.log(`| Closed | ${closed} |`);
  console.log(`| **Total** | **${total}** |`);

  if (critical.length > 0) {
    console.log(`\n## Critical / Blocker (open)\n`);
    critical.forEach((r) => console.log(`- **${r.id}** ${r.title} [${r.component}] ${r.assignee ? `→ ${r.assignee}` : "(unassigned)"}`));
  }
}

function reportWeekly(db: any, cfg: any, now: Date) {
  const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString();
  const opened = db.query("SELECT id,title,severity,component FROM tickets WHERE created_at >= ? ORDER BY severity").all(weekAgo) as any[];
  const closed = db.query("SELECT id,title,component FROM tickets WHERE status='closed' AND updated_at >= ?").all(weekAgo) as any[];

  const weekNum = getWeekNumber(now);
  console.log(`# ${cfg.project.name} — Week ${weekNum} Ticket Report\n`);
  console.log(`_${now.toISOString().slice(0, 10)}_\n`);

  console.log(`## Opened this week (${opened.length})\n`);
  if (opened.length === 0) console.log("_None_");
  opened.forEach((r) => console.log(`- **${r.id}** ${r.title} [${r.severity}] [${r.component}]`));

  console.log(`\n## Closed this week (${closed.length})\n`);
  if (closed.length === 0) console.log("_None_");
  closed.forEach((r) => console.log(`- **${r.id}** ${r.title} [${r.component}]`));
}

function reportByComponent(db: any, cfg: any, component: string) {
  const where = component ? "WHERE component = ?" : "";
  const params = component ? [component] : [];
  const rows = db.query(`SELECT id,title,status,severity,priority,assignee FROM tickets ${where} ORDER BY priority,severity`).all(...params) as any[];
  const title = component ? `Component: ${component}` : "All Components";

  console.log(`# ${cfg.project.name} — ${title}\n`);
  rows.forEach((r) => {
    const assignee = r.assignee ? ` → ${r.assignee}` : "";
    console.log(`- [${r.status}] **${r.id}** ${r.title} (${r.severity}/${r.priority})${assignee}`);
  });
}

function getWeekNumber(d: Date): number {
  const start = new Date(d.getFullYear(), 0, 1);
  return Math.ceil(((d.getTime() - start.getTime()) / 86400000 + start.getDay() + 1) / 7);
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
