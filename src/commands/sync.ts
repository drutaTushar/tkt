import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { findRoot } from "../config";
import { parse } from "../markdown";
import { openDb, upsertTicket } from "../db";

export function cmdSync() {
  const root = findRoot();
  const ticketsDir = join(root, ".tickets");
  const db = openDb(ticketsDir);

  const files = readdirSync(ticketsDir).filter((f) => f.endsWith(".md"));
  let count = 0;

  for (const file of files) {
    try {
      const ticket = parse(readFileSync(join(ticketsDir, file), "utf8"));
      upsertTicket(db, ticket);
      count++;
    } catch (e: any) {
      console.error(`Skipping ${file}: ${e.message}`);
    }
  }

  console.log(`Synced ${count} ticket(s) into tickets.db`);
}
