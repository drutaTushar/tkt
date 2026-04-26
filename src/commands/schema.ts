import { join } from "path";
import { findRoot, loadConfig } from "../config";
import { openDb } from "../db";

export function cmdSchema() {
  const root = findRoot();
  const cfg = loadConfig(root);
  const db = openDb(join(root, ".tickets"));

  const v = (arr: string[]) => arr.join(", ");

  console.log(`# tickets.db Schema\n`);

  console.log(`## Table: tickets\n`);
  console.log(`| Column | Type | Notes |`);
  console.log(`|---|---|---|`);
  console.log(`| id | TEXT PK | e.g. BUG-0001, FEAT-0002 |`);
  console.log(`| title | TEXT | |`);
  console.log(`| type | TEXT | ${v(cfg.types)} |`);
  console.log(`| status | TEXT | ${v(cfg.statuses)} |`);
  console.log(`| severity | TEXT | ${v(cfg.severities)} |`);
  console.log(`| priority | TEXT | ${v(cfg.priorities)} |`);
  console.log(`| component | TEXT | ${v(cfg.components)} |`);
  console.log(`| labels | TEXT | comma-separated, values: ${v(cfg.labels)} |`);
  console.log(`| reporter | TEXT | ${v(cfg.team)} |`);
  console.log(`| assignee | TEXT | ${v(cfg.team)} |`);
  console.log(`| reproducible | INTEGER | 0 or 1 |`);
  console.log(`| repro_rate | REAL | 0–100 |`);
  console.log(`| environment | TEXT | ${v(cfg.environments)} |`);
  console.log(`| affected_version | TEXT | |`);
  console.log(`| date_observed | TEXT | YYYY-MM-DD |`);
  console.log(`| screenshot | TEXT | file path |`);
  console.log(`| logfile | TEXT | file path |`);
  console.log(`| description | TEXT | full markdown body |`);
  console.log(`| created_at | TEXT | ISO 8601 |`);
  console.log(`| updated_at | TEXT | ISO 8601 |`);

  console.log(`\n## Table: comments\n`);
  console.log(`| Column | Type | Notes |`);
  console.log(`|---|---|---|`);
  console.log(`| id | INTEGER PK | autoincrement |`);
  console.log(`| ticket_id | TEXT FK | → tickets.id |`);
  console.log(`| author | TEXT | |`);
  console.log(`| body | TEXT | |`);
  console.log(`| created_at | TEXT | ISO 8601 |`);

  console.log(`\n## Example queries\n`);
  console.log(`\`\`\`sql`);
  console.log(`-- Open tickets by priority`);
  console.log(`SELECT id, title, severity, component, assignee`);
  console.log(`FROM tickets WHERE status = 'open' ORDER BY priority, severity;\n`);
  console.log(`-- Ticket count by component`);
  console.log(`SELECT component, COUNT(*) as total,`);
  console.log(`  SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) as open`);
  console.log(`FROM tickets GROUP BY component ORDER BY total DESC;\n`);
  console.log(`-- Recent comments`);
  console.log(`SELECT c.ticket_id, t.title, c.author, c.body, c.created_at`);
  console.log(`FROM comments c JOIN tickets t ON c.ticket_id = t.id`);
  console.log(`ORDER BY c.created_at DESC LIMIT 10;`);
  console.log(`\`\`\``);

  // Also output row counts so agent knows what it's working with
  const ticketCount = (db.query("SELECT COUNT(*) as n FROM tickets").get() as any).n;
  const commentCount = (db.query("SELECT COUNT(*) as n FROM comments").get() as any).n;
  console.log(`\n## Current data\n`);
  console.log(`- tickets: ${ticketCount} rows`);
  console.log(`- comments: ${commentCount} rows`);
}
