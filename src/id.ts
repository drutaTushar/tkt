import { randomBytes } from "crypto";
import { existsSync, readdirSync, statSync } from "fs";
import { join } from "path";

const SHARDS = 10;
const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function generateId(): { id: string; shard: string } {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, ""); // YYYYMMDD
  const suffix = randomBytes(2).toString("hex");                  // 4 hex chars
  const shard = String(now.getMinutes() % SHARDS);
  return { id: `${date}-${suffix}`, shard };
}

export function isValidId(id: string): boolean {
  return VALID_ID.test(id);
}

export function findTicketFile(ticketsDir: string, id: string): string | null {
  if (!isValidId(id)) return null; // also blocks path traversal ("../x")
  for (let s = 0; s < SHARDS; s++) {
    const p = join(ticketsDir, String(s), `${id}.md`);
    if (existsSync(p)) return p;
  }
  return null;
}

/** All ticket files in shard directories. Temp files (*.tmp) are never matched. */
export function findAllTickets(ticketsDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(ticketsDir)) {
    if (entry === "templates" || entry.startsWith(".")) continue;
    const full = join(ticketsDir, entry);
    if (!statSync(full).isDirectory()) continue;
    for (const f of readdirSync(full)) {
      if (f.endsWith(".md") && !f.startsWith(".")) results.push(join(full, f));
    }
  }
  return results.sort();
}
