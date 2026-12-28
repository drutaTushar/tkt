import { parseFlags } from "../flags";
import { print } from "../out";
import { Tickets } from "../tickets";
import { renderAll } from "../view";
import { Workstreams } from "../ws";

/**
 * tkt sync [--rebuild] [--quiet]: refresh the live index now (every command
 * does this anyway) and re-render this worktree's .tickets/.view. --rebuild
 * drops the live store and rebuilds it from the files and branches; feed
 * cursors from before then get exit code 4. The git hooks run sync --quiet.
 */
export function cmdSync(args: string[]) {
  const flags = parseFlags(args, ["rebuild", "quiet", "json"]);
  const t = Tickets.open();
  const w = new Workstreams(t);
  if (flags.has("rebuild")) { t.ledger.rebuild(); w.ledger.rebuild(); }
  else { t.ledger.refresh(); w.ledger.refresh(); }
  w.close();
  const view = renderAll(t);
  const n = t.list().length;
  if (flags.has("quiet")) return;
  print({ tickets: n, rebuilt: flags.has("rebuild"), view },
    `${flags.has("rebuild") ? "Rebuilt" : "Synced"}: ${n} ticket(s) in the live view; .tickets/.view: ${view.written} written, ${view.removed} removed.`);
}
