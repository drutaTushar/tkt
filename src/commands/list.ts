import { parseFlags } from "../flags";
import { print } from "../out";
import { renderList } from "../render";
import { Tickets, type ListItem } from "../tickets";

const FILTERS: Record<string, string> = {
  status: "status", severity: "severity", priority: "priority", component: "component",
  type: "type", assignee: "assignee", reporter: "reporter", env: "environment", label: "labels",
};

/**
 * tkt list [--status a,b] [--assignee x | --assignee ""] [...filters]
 *          [--ready] [--conflicted] [--unmerged] [--branch] [--json]
 * A filter takes a comma-separated list of accepted values; an empty value
 * matches an empty field (--assignee "" = unassigned).
 */
export function cmdList(args: string[]) {
  const flags = parseFlags(args, [...Object.keys(FILTERS), "ready", "conflicted", "unmerged", "branch", "json"]);
  const t = Tickets.open();
  const all = t.list(flags.has("branch") ? "branch" : "live");

  let items = flags.has("ready") ? t.ready(all) : all;
  for (const [flag, field] of Object.entries(FILTERS)) {
    if (!flags.has(flag)) continue;
    const want = (flags.get(flag) ?? "").split(",").map((v) => v.trim().toLowerCase());
    items = items.filter((i) => field === "labels"
      ? want.some((w) => (w === "" ? !i.sets.labels!.length : i.sets.labels!.some((l) => l.toLowerCase() === w)))
      : want.includes((i.fields[field] ?? "").toLowerCase()));
  }
  if (flags.has("conflicted")) items = items.filter((i) => i.conflicts.length > 0);
  if (flags.has("unmerged")) items = items.filter((i) => i.unmerged);

  const rank = (list: string[] | undefined, v: string | undefined) => {
    const k = (list ?? []).indexOf(v ?? "");
    return k < 0 ? 1e6 : k;
  };
  items.sort((a, b) =>
    rank(t.cfg.priorities, a.fields.priority) - rank(t.cfg.priorities, b.fields.priority) ||
    rank(t.cfg.severities, a.fields.severity) - rank(t.cfg.severities, b.fields.severity) ||
    a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

  print(items satisfies ListItem[], () => renderList(items));
}
