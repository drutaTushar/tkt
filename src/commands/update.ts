import { TktError } from "../errors";
import { parseFlags } from "../flags";
import type { Conditions } from "../ledger/ledger";
import { print, readStdin } from "../out";
import { SCALAR_FIELDS, SET_FIELDS, Tickets, type Change, type WriteResult } from "../tickets";
import { positional } from "./show";

const CONDITION_FIELDS = [...SCALAR_FIELDS, ...SET_FIELDS];
const dash = (f: string) => f.replace(/_/g, "-");

/**
 * tkt update <id> --field value ... [--if-rev N] [--if field=value,...] [--json]
 * --labels sets the whole list (removing labels it does not name, including
 * ones just added elsewhere); --add-label / --remove-label touch only those.
 */
export function cmdUpdate(args: string[]) {
  const usage = "tkt update <ID> --field value ... [--if-rev N] [--if field=value,...] [--json]";
  const id = positional(args, usage);
  const fieldFlags = [...SCALAR_FIELDS, ...SET_FIELDS, "description"].map(dash);
  const flags = parseFlags(args.slice(1), [...fieldFlags, "add-label", "remove-label", "if-rev", "if", "json"]);
  const cond = parseConditions(flags.get("if-rev"), flags.all("if"));

  const ch: Change = {};
  for (const f of SCALAR_FIELDS) {
    const v = flags.get(dash(f));
    if (v !== undefined) (ch.set ??= {})[f] = v;
  }
  for (const f of SET_FIELDS) {
    if (flags.has(dash(f))) (ch.sets ??= {})[f] = (flags.get(dash(f)) ?? "").split(",");
  }
  const list = (name: string) => flags.all(name).flatMap((v) => v.split(","));
  if (flags.has("add-label")) ch.add = { labels: list("add-label") };
  if (flags.has("remove-label")) ch.remove = { labels: list("remove-label") };
  if (flags.has("description")) {
    // A whole-body rewrite: only against a version the caller has read.
    if (cond.ifRev === undefined) {
      throw new TktError("--description replaces the whole description; pass --if-rev <rev you read> so a concurrent edit is never overwritten.");
    }
    ch.description = flags.get("description") ?? "";
  }
  if (!ch.set && !ch.sets && !ch.add && !ch.remove && ch.description === undefined) {
    throw new TktError(`No fields to update. Use ${fieldFlags.map((f) => "--" + f).join(" ")}`);
  }
  const r = Tickets.open().update(id, ch, cond);
  report(r, r.changed ? `Updated ${id} (rev ${r.rev})` : `No changes to ${id} (rev ${r.rev})`);
}

/** tkt comment <id> <text> | --stdin [--json]. Comments never conflict. */
export async function cmdComment(args: string[]) {
  const usage = "tkt comment <ID> <text> | tkt comment <ID> --stdin";
  const id = positional(args, usage);
  const flags = parseFlags(args.slice(1), ["stdin", "json"]);
  const body = flags.has("stdin") ? await readStdin() : flags.positional.join(" ");
  if (!body.trim()) throw new TktError(`Usage: ${usage}`);
  const r = Tickets.open().comment(id, body);
  report(r, `Comment added to ${id} (rev ${r.rev})`);
}

/** tkt claim <id> [--from <actor>] [--if-rev N] [--json] */
export function cmdClaim(args: string[]) {
  const id = positional(args, "tkt claim <ID> [--from <actor>] [--if-rev N] [--json]");
  const flags = parseFlags(args.slice(1), ["from", "if-rev", "json"]);
  const t = Tickets.open();
  const { ifRev } = parseConditions(flags.get("if-rev"), []);
  const r = t.claim(id, { ...(flags.has("from") ? { from: flags.get("from")! } : {}), ...(ifRev !== undefined ? { ifRev } : {}) });
  report(r, r.changed ? `Claimed ${id} for ${t.actor} (rev ${r.rev})` : `${id} is already claimed by you (rev ${r.rev})`);
}

/** tkt release <id> [--from <actor>] [--json] */
export function cmdRelease(args: string[]) {
  const id = positional(args, "tkt release <ID> [--from <actor>] [--json]");
  const flags = parseFlags(args.slice(1), ["from", "json"]);
  const r = Tickets.open().release(id, flags.has("from") ? { from: flags.get("from")! } : {});
  report(r, `Released ${id} (rev ${r.rev})`);
}

function report(r: WriteResult, text: string) {
  print(r, r.path ? `${text}\n  commit: ${r.path}` : text);
}

/** --if-rev N and --if "status=open|review,assignee=" (repeatable; `|` separates accepted values). */
export function parseConditions(ifRev: string | undefined, ifSpecs: string[]): Conditions {
  const cond: Conditions = {};
  if (ifRev !== undefined) {
    if (!/^\d+$/.test(ifRev)) throw new TktError(`--if-rev expects a number, got "${ifRev}"`);
    cond.ifRev = Number(ifRev);
  }
  for (const spec of ifSpecs) {
    for (const part of spec.split(",")) {
      if (!part.trim()) continue;
      const eq = part.indexOf("=");
      const field = (eq < 0 ? part : part.slice(0, eq)).trim().replace(/-/g, "_");
      if (eq < 0 || !(CONDITION_FIELDS as readonly string[]).includes(field)) {
        throw new TktError(`Bad --if condition "${part}". Use field=value (or field=a|b) with one of: ${CONDITION_FIELDS.join(", ")}`);
      }
      const values = part.slice(eq + 1).split("|").map((v) => v.trim());
      (cond.ifFields ??= {})[field] = values.length === 1 ? values[0]! : values;
    }
  }
  return cond;
}
