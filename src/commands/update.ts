import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { findRoot, loadConfig } from "../config";
import { parse, serialize } from "../markdown";
import { openDb, upsertTicket } from "../db";

const MUTABLE_FIELDS = ["status", "severity", "priority", "component", "assignee", "affected_version", "environment", "title", "type"];

export function cmdUpdate(args: string[]) {
  const id = args[0]?.toUpperCase();
  if (!id) { console.error("Usage: tkt update <ID> --field value ..."); process.exit(1); }

  const root = findRoot();
  const cfg = loadConfig(root);
  const ticketsDir = join(root, ".tickets");
  const filePath = join(ticketsDir, `${id}.md`);

  if (!existsSync(filePath)) { console.error(`Ticket ${id} not found.`); process.exit(1); }

  const ticket = parse(readFileSync(filePath, "utf8"));
  const flags = parseFlags(args.slice(1));
  let changed = false;

  for (const field of MUTABLE_FIELDS) {
    const flag = `--${field.replace(/_/g, "-")}`;
    if (flags[flag] !== undefined) {
      const val = flags[flag]!;
      validateField(field, val, cfg);
      (ticket as any)[field] = val;
      changed = true;
    }
  }

  if (!changed) { console.error("No fields to update. Use --status, --severity, --assignee, etc."); process.exit(1); }

  ticket.updated_at = new Date().toISOString();
  writeFileSync(filePath, serialize(ticket));

  const db = openDb(ticketsDir);
  upsertTicket(db, ticket);

  console.log(`Updated ${id}`);
}

export function cmdComment(args: string[]) {
  const id = args[0]?.toUpperCase();
  const body = args.slice(1).join(" ");
  if (!id || !body) { console.error("Usage: tkt comment <ID> <text>"); process.exit(1); }

  const root = findRoot();
  const ticketsDir = join(root, ".tickets");
  const filePath = join(ticketsDir, `${id}.md`);

  if (!existsSync(filePath)) { console.error(`Ticket ${id} not found.`); process.exit(1); }

  const ticket = parse(readFileSync(filePath, "utf8"));
  const now = new Date().toISOString();

  ticket.comments.push({
    author: process.env.USER ?? "unknown",
    body,
    created_at: now,
  });
  ticket.updated_at = now;

  writeFileSync(filePath, serialize(ticket));

  const db = openDb(ticketsDir);
  upsertTicket(db, ticket);

  console.log(`Comment added to ${id}`);
}

function validateField(field: string, val: string, cfg: any) {
  const map: Record<string, string[]> = {
    status: cfg.statuses, severity: cfg.severities, priority: cfg.priorities,
    component: cfg.components, type: cfg.types, environment: cfg.environments,
  };
  const allowed = map[field];
  if (allowed && !allowed.includes(val)) {
    console.error(`Invalid ${field} "${val}". Allowed: ${allowed.join(", ")}`);
    process.exit(1);
  }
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
