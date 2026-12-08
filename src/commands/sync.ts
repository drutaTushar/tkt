import { parseFlags } from "../flags";
import { print } from "../out";
import { Tickets } from "../tickets";

/**
 * tkt sync [--rebuild] [--quiet]: refresh the live index now (every command
 * does this anyway). --rebuild drops the live store and rebuilds it from the
 * files and branches; feed cursors from before then get exit code 4.
 */
export function cmdSync(args: string[]) {
  const flags = parseFlags(args, ["rebuild", "quiet", "json"]);
  const t = Tickets.open();
  if (flags.has("rebuild")) t.ledger.rebuild();
  else t.ledger.refresh();
  const n = t.list().length;
  if (!flags.has("quiet")) print({ tickets: n, rebuilt: flags.has("rebuild") }, `${flags.has("rebuild") ? "Rebuilt" : "Synced"}: ${n} ticket(s) in the live view.`);
}
