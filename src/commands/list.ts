import { join } from "path";
import { findRoot, loadConfig } from "../config";
import { openDb } from "../db";

export function cmdList(args: string[]) {
  const flags = parseFlags(args);
  const root = findRoot();
  const ticketsDir = join(root, ".tickets");
  const db = openDb(ticketsDir);
  const json = flags["--json"] !== undefined;

  const conditions: string[] = [];
  const params: string[] = [];

  const filterMap: Record<string, string> = {
    "--status": "status",
    "--severity": "severity",
    "--priority": "priority",
    "--component": "component",
    "--type": "type",
    "--assignee": "assignee",
    "--reporter": "reporter",
    "--env": "environment",
  };

  for (const [flag, col] of Object.entries(filterMap)) {
    if (flags[flag]) {
      conditions.push(`${col} = ?`);
      params.push(flags[flag]!);
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.query(`SELECT id,title,type,status,severity,priority,component,assignee,updated_at FROM tickets ${where} ORDER BY priority,severity,created_at`).all(...params) as any[];

  if (json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (rows.length === 0) {
    console.log("No tickets found.");
    return;
  }

  const colW = { id: 10, title: 40, type: 10, status: 12, sev: 9, pri: 4, comp: 12, assignee: 12 };
  const hr = "-".repeat(Object.values(colW).reduce((a, b) => a + b + 2, 0));

  console.log(
    pad("ID", colW.id) + "  " + pad("Title", colW.title) + "  " +
    pad("Type", colW.type) + "  " + pad("Status", colW.status) + "  " +
    pad("Sev", colW.sev) + "  " + pad("Pri", colW.pri) + "  " +
    pad("Component", colW.comp) + "  " + pad("Assignee", colW.assignee)
  );
  console.log(hr);

  for (const r of rows) {
    console.log(
      pad(r.id, colW.id) + "  " + pad(r.title, colW.title) + "  " +
      pad(r.type, colW.type) + "  " + pad(r.status, colW.status) + "  " +
      pad(r.severity, colW.sev) + "  " + pad(r.priority, colW.pri) + "  " +
      pad(r.component, colW.comp) + "  " + pad(r.assignee ?? "", colW.assignee)
    );
  }

  console.log(`\n${rows.length} ticket(s)`);
}

function pad(s: string, w: number): string {
  return s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w);
}

function parseFlags(args: string[]): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const val = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "";
      result[args[i - (val ? 1 : 0)]] = val || "";
    }
  }
  return result;
}
