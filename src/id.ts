import { randomBytes } from "crypto";

export function generateId(): { id: string; shard: string } {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, ""); // YYYYMMDD
  const suffix = randomBytes(2).toString("hex");                  // 4 hex chars
  const shard = String(now.getMinutes() % 10);
  return { id: `${date}-${suffix}`, shard };
}

export function findTicketFile(ticketsDir: string, id: string): string | null {
  const { existsSync } = require("fs");
  const { join } = require("path");
  for (let s = 0; s < 10; s++) {
    const p = join(ticketsDir, String(s), `${id}.md`);
    if (existsSync(p)) return p;
  }
  return null;
}
