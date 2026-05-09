import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { findRoot } from "../config";
import { parse } from "../markdown";
import { openDb, upsertTicket } from "../db";

export function cmdSync() {
  const root = findRoot();
  const ticketsDir = join(root, ".tickets");
  const db = openDb(ticketsDir);

  const files = findAllTickets(ticketsDir);
  let count = 0;

  for (const file of files) {
    try {
      const ticket = parse(readFileSync(file, "utf8"));
      upsertTicket(db, ticket, file);
      count++;
    } catch (e: any) {
      console.error(`Skipping ${file}: ${e.message}`);
    }
  }

  console.log(`Synced ${count} ticket(s) into tickets.db`);
}

export function findAllTickets(ticketsDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(ticketsDir)) {
    const full = join(ticketsDir, entry);
    if (entry === "templates" || entry.startsWith(".")) continue;
    if (statSync(full).isDirectory()) {
      for (const f of readdirSync(full)) {
        if (f.endsWith(".md")) results.push(join(full, f));
      }
    }
  }
  return results;
}
