import { EXIT, TktError } from "../errors";
import { parseFlags } from "../flags";
import { decodeEvent, getMeta } from "../db";
import { describeEvent, openStore } from "../store";

/**
 * tkt changes [--since <cursor>] [--ticket <id>] [--limit N] [--json]
 *
 * The cursor is "<epoch>:<seq>". The epoch changes whenever the index is
 * rebuilt; an old cursor then yields exit code 4 ("full refresh needed")
 * plus a fresh cursor.
 */
export function cmdChanges(args: string[]) {
  const flags = parseFlags(args, ["since", "ticket", "limit", "json"]);
  const { db } = openStore();
  const epoch = getMeta(db, "epoch")!;
  const json = flags.has("json");
  const ticket = flags.get("ticket") || undefined;
  const limitRaw = flags.get("limit");
  if (limitRaw !== undefined && !/^\d+$/.test(limitRaw)) throw new TktError(`--limit expects a number`);

  let sinceSeq: number | undefined;
  let reset = false;
  if (flags.has("since")) {
    const m = (flags.get("since") ?? "").match(/^([0-9a-f]+):(\d+)$/);
    if (!m) throw new TktError(`Bad cursor "${flags.get("since")}". Expected <epoch>:<seq> as printed by tkt changes.`);
    if (m[1] !== epoch) reset = true;
    else sinceSeq = Number(m[2]);
  }
  const limit = limitRaw ? Number(limitRaw) : sinceSeq !== undefined ? 1000 : 20;

  // One read transaction → events and max seq come from the same snapshot.
  const { rows, maxSeq } = db.transaction(() => {
    const maxSeq = (db.query("SELECT COALESCE(MAX(seq), 0) AS m FROM events").get() as any).m as number;
    if (reset) return { rows: [] as any[], maxSeq };
    const where = [sinceSeq !== undefined ? "seq > $since" : "1", ticket ? "ticket_id = $ticket" : "1"].join(" AND ");
    const params: Record<string, string | number> = { $limit: limit };
    if (sinceSeq !== undefined) params.$since = sinceSeq;
    if (ticket) params.$ticket = ticket;
    const rows = sinceSeq !== undefined
      ? db.query(`SELECT * FROM events WHERE ${where} ORDER BY seq ASC LIMIT $limit`).all(params)
      : (db.query(`SELECT * FROM events WHERE ${where} ORDER BY seq DESC LIMIT $limit`).all(params) as any[]).reverse();
    return { rows: rows as any[], maxSeq };
  }).deferred();

  const events = rows.map(decodeEvent);
  // If the page is full there may be more: resume after the last row returned.
  const last = sinceSeq !== undefined && events.length === limit ? events.at(-1)!.seq : maxSeq;
  const cursor = `${epoch}:${last}`;

  if (json) {
    console.log(JSON.stringify({ cursor, reset, events }, null, 2));
  } else if (reset) {
    console.log("Cursor is from a previous index (tickets.db was rebuilt). Re-read the tickets you care about.");
  } else {
    if (!events.length) console.log("(no changes)");
    for (const e of events) console.log(`${e.seq}\t${e.at}\t${e.ticket_id}\t${describeEvent(e)}`);
  }
  if (!json) console.log(`cursor: ${cursor}`);
  if (reset) process.exitCode = EXIT.RESET;
}
