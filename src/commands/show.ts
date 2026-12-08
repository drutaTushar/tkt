import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { print } from "../out";
import { renderLog, renderTicket } from "../render";
import { snapshot } from "../snapshot";
import { Tickets } from "../tickets";

/** tkt show <id> [--branch] [--json] */
export function cmdShow(args: string[]) {
  const id = positional(args, "tkt show <ID> [--branch] [--json]");
  const flags = parseFlags(args.slice(1), ["branch", "json"]);
  const t = Tickets.open().mustGet(id, flags.has("branch") ? "branch" : "live");
  print(t, () => renderTicket(t));
}

/** tkt log <id> [--branch] [--json]: every event, oldest first. */
export function cmdLog(args: string[]) {
  const id = positional(args, "tkt log <ID> [--branch] [--json]");
  const flags = parseFlags(args.slice(1), ["branch", "json"]);
  const entries = Tickets.open().log(id, flags.has("branch") ? "branch" : "live");
  print(entries, () => renderLog(entries));
}

/** tkt query <sql> [--branch] [--json]: read-only SQL over a snapshot of the chosen view. */
export function cmdQuery(args: string[]) {
  const json = args.includes("--json");
  const branch = args.includes("--branch");
  const sql = args.filter((a) => a !== "--json" && a !== "--branch").join(" ").trim();
  if (!sql) throw new TktError("Usage: tkt query <sql> [--branch] [--json]");

  const db = snapshot(Tickets.open(), branch ? "branch" : "live");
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

export function positional(args: string[], usage: string): string {
  const id = args[0];
  if (!id || id.startsWith("--")) throw new TktError(`Usage: ${usage}`);
  return id;
}
