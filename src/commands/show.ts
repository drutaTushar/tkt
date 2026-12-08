import { readFileSync } from "fs";
import { join } from "path";
import { findRoot } from "../config";
import { TktError } from "../errors";
import { findTicketFile } from "../id";
import { openStore } from "../store";

export function cmdShow(args: string[]) {
  const id = args[0];
  if (!id) throw new TktError("Usage: tkt show <ID>");

  // Read the file directly: it is the source of truth and is replaced atomically.
  const filePath = findTicketFile(join(findRoot(), ".tickets"), id);
  if (!filePath) throw new TktError(`Ticket ${id} not found.`);

  process.stdout.write(readFileSync(filePath, "utf8"));
}

export function cmdQuery(args: string[]) {
  const json = args.includes("--json");
  const sql = args.filter((a) => a !== "--json").join(" ").trim();
  if (!sql) throw new TktError("Usage: tkt query <sql> [--json]");

  const { db } = openStore();
  db.exec("PRAGMA query_only = ON"); // the index mirrors the files; never write to it directly

  let rows: any[];
  try {
    rows = db.query(sql).all() as any[];
  } catch (e: any) {
    throw new TktError(`Query error: ${e.message}`);
  }

  if (json || process.stdout.isTTY !== true) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length === 0) { console.log("(no rows)"); return; }
  const keys = Object.keys(rows[0]);
  console.log(keys.join("\t"));
  console.log("-".repeat(keys.join("\t").length));
  rows.forEach((r) => console.log(keys.map((k) => String(r[k] ?? "")).join("\t")));
}
