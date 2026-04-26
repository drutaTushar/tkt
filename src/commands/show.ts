import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { findRoot } from "../config";
import { openDb } from "../db";

export function cmdShow(args: string[]) {
  const id = args[0];
  if (!id) { console.error("Usage: tkt show <ID>"); process.exit(1); }

  const root = findRoot();
  const ticketsDir = join(root, ".tickets");
  const filePath = join(ticketsDir, `${id.toUpperCase()}.md`);

  if (!existsSync(filePath)) {
    console.error(`Ticket ${id} not found.`);
    process.exit(1);
  }

  console.log(readFileSync(filePath, "utf8"));
}

export function cmdQuery(args: string[]) {
  const sql = args.join(" ");
  if (!sql) { console.error("Usage: tkt query <sql>"); process.exit(1); }

  const root = findRoot();
  const db = openDb(join(root, ".tickets"));
  const flag = args.includes("--json");

  try {
    const rows = db.query(sql.replace("--json", "").trim()).all() as any[];
    if (flag || process.stdout.isTTY === false) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      if (rows.length === 0) { console.log("(no rows)"); return; }
      const keys = Object.keys(rows[0]);
      console.log(keys.join("\t"));
      console.log("-".repeat(keys.join("\t").length));
      rows.forEach((r) => console.log(keys.map((k) => String(r[k] ?? "")).join("\t")));
    }
  } catch (e: any) {
    console.error("Query error:", e.message);
    process.exit(1);
  }
}
