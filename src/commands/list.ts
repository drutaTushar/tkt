import { parseFlags } from "../flags";
import { openStore } from "../store";

const FILTERS: Record<string, string> = {
  status: "status",
  severity: "severity",
  priority: "priority",
  component: "component",
  type: "type",
  assignee: "assignee",
  reporter: "reporter",
  env: "environment",
};

export function cmdList(args: string[]) {
  const flags = parseFlags(args, [...Object.keys(FILTERS), "json"]);
  const { db } = openStore();
  const json = flags.has("json");

  const conditions: string[] = [];
  const params: string[] = [];

  for (const [flag, col] of Object.entries(FILTERS)) {
    const v = flags.get(flag);
    if (v) {
      conditions.push(`${col} = ? COLLATE NOCASE`);
      params.push(v);
    }
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.query(`SELECT id,title,type,status,severity,priority,component,assignee,rev,updated_at FROM tickets ${where} ORDER BY priority,severity,created_at`).all(...params) as any[];

  if (json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (rows.length === 0) {
    console.log("No tickets found.");
    return;
  }

  const colW = { id: 15, title: 38, type: 10, status: 12, sev: 9, pri: 4, comp: 12, assignee: 12 };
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

function pad(s: string | null, w: number): string {
  const v = s ?? "";
  return v.length > w ? v.slice(0, w - 1) + "…" : v.padEnd(w);
}
