import { parseFlags } from "../flags";
import { print } from "../out";
import { catalog, run } from "../report";
import { Tickets } from "../tickets";

/**
 * tkt report [--template <name>] [--<param> value ...] [--branch] [--json]
 * tkt report --list [--json]
 *
 * Markdown by default; --json gives the rows of every section (src/report.ts).
 */
export function cmdReport(args: string[]) {
  const flags = parseFlags(args); // free-form: every --flag becomes a {{flag}} variable
  const t = Tickets.open();
  if (flags.has("list")) {
    const list = catalog(t);
    const rows = list.map((x) => [x.template, x.source,
      x.params.map((p) => `--${p.name} ${p.choices.length ? p.choices.join("|") : p.default || "<value>"}`).join(" "), x.title]);
    const width = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
    print(list, () => rows.map((r) => r.map((c, i) => (i < 3 ? c.padEnd(width[i]!) : c)).join("  ")).join("\n"));
    return;
  }
  const values = Object.fromEntries(flags.names().map((k) => [k, flags.get(k) ?? ""]));
  const r = run(t, flags.get("template") || "summary", values, flags.has("branch") ? "branch" : "live");
  print(r, r.markdown);
}
