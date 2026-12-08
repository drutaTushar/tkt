import { EXIT, TktError } from "../errors";
import { parseFlags } from "../flags";
import { print } from "../out";
import { renderChanges } from "../render";
import { Tickets } from "../tickets";

/**
 * tkt changes [--since <cursor>] [--wait <seconds>] [--ticket <id>] [--limit N] [--json]
 *
 * The cursor is "<epoch>:<seq>". The epoch changes whenever the index is
 * rebuilt; an old cursor then yields exit code 4 ("full resync needed") and
 * a fresh cursor. --wait blocks until something after the cursor exists, or
 * the time passes (then: no rows, same cursor, exit 0).
 */
export async function cmdChanges(args: string[]) {
  const flags = parseFlags(args, ["since", "ticket", "limit", "wait", "json"]);
  const num = (name: string) => {
    const v = flags.get(name);
    if (v === undefined) return undefined;
    if (!/^\d+(\.\d+)?$/.test(v)) throw new TktError(`--${name} expects a number, got "${v}"`);
    return Number(v);
  };
  const since = flags.get("since") || undefined;
  const ticket = flags.get("ticket") || undefined;
  const wait = num("wait");
  if (wait !== undefined && !since) throw new TktError("--wait needs --since <cursor> (take one from a previous tkt changes).");
  const limit = num("limit") ?? (since ? 1000 : 20);
  const t = Tickets.open();

  let page = t.changes(since, limit, ticket);
  if (wait !== undefined) {
    const deadline = Date.now() + wait * 1000;
    // With --ticket, other tickets' changes wake us up too: keep waiting from the new cursor.
    while (!page.reset && !page.rows.length && Date.now() < deadline) {
      if (!(await t.wait(page.cursor, (deadline - Date.now()) / 1000))) break;
      page = t.changes(page.cursor, limit, ticket);
    }
  }
  print(page, () => renderChanges(page.rows, page.cursor, page.reset));
  if (page.reset) process.exitCode = EXIT.RESET;
}
