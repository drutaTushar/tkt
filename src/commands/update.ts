import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { isValidId } from "../id";
import { actor, canonical, fieldValue, mutateTicket, openStore, type Conditions } from "../store";

const SCALAR_FIELDS = [
  "status", "severity", "priority", "component", "assignee", "affected_version",
  "environment", "title", "type",
];
const CONDITION_FIELDS = [...SCALAR_FIELDS, "labels", "reporter"];

export function cmdUpdate(args: string[]) {
  const id = requireId(args[0], "tkt update <ID> --field value ... [--if-rev N] [--if field=value]");
  const flagNames = [...SCALAR_FIELDS, "labels", "description"].map((f) => f.replace(/_/g, "-"));
  const flags = parseFlags(args.slice(1), [...flagNames, "if-rev", "if"]);
  const store = openStore();
  const cond = parseConditions(flags.get("if-rev"), flags.all("if"));

  // Validate and canonicalize before taking the lock.
  const wanted: Record<string, string | string[]> = {};
  for (const field of SCALAR_FIELDS) {
    const v = flags.get(field.replace(/_/g, "-"));
    if (v === undefined) continue;
    wanted[field] = field === "component" && v === "" ? "" : canonical(store.cfg, field, v);
  }
  if (flags.has("labels")) {
    wanted.labels = (flags.get("labels") ?? "").split(",").map((l) => l.trim()).filter(Boolean)
      .map((l) => canonical(store.cfg, "labels", l));
  }
  if (flags.has("description")) {
    // Whole-body rewrite: only allowed against a known version.
    if (cond.ifRev === undefined) {
      throw new TktError("--description replaces the whole description; pass --if-rev <rev you read> so a concurrent edit is never overwritten.");
    }
    wanted.description = flags.get("description") ?? "";
  }
  if (!Object.keys(wanted).length) {
    throw new TktError("No fields to update. Use --status, --severity, --assignee, --labels, --description, etc.");
  }

  const { ticket, changed } = mutateTicket(store, id, (t) => {
    const changes: Record<string, [unknown, unknown]> = {};
    for (const [field, v] of Object.entries(wanted)) {
      const before = (t as any)[field];
      const same = Array.isArray(v) ? fieldValue(t, field) === v.join(",") : before === v;
      if (same) continue;
      changes[field] = field === "description" ? [null, null] : [before, v];
      (t as any)[field] = v;
    }
    return Object.keys(changes).length ? { op: "update", data: { changes } } : null;
  }, cond);

  console.log(changed ? `Updated ${id} (rev ${ticket.rev})` : `No changes to ${id} (rev ${ticket.rev})`);
}

export function cmdComment(args: string[]) {
  const id = requireId(args[0], "tkt comment <ID> <text>");
  const body = args.slice(1).join(" ").trim();
  if (!body) throw new TktError("Usage: tkt comment <ID> <text>");

  const store = openStore();
  // Comments are append-only: they never conflict, so no condition is needed.
  const { ticket } = mutateTicket(store, id, (t) => {
    t.comments.push({ author: actor(), body, created_at: new Date().toISOString() });
    return { op: "comment", data: { n: t.comments.length - 1, excerpt: body.slice(0, 200) } };
  });
  console.log(`Comment added to ${id} (rev ${ticket.rev})`);
}

function requireId(id: string | undefined, usage: string): string {
  if (!id || id.startsWith("--")) throw new TktError(`Usage: ${usage}`);
  if (!isValidId(id)) throw new TktError(`Invalid ticket id "${id}".`);
  return id;
}

/** --if-rev N and --if "status=open,assignee=" (repeatable). */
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
      if (eq < 0 || !CONDITION_FIELDS.includes(field)) {
        throw new TktError(`Bad --if condition "${part}". Use field=value with one of: ${CONDITION_FIELDS.join(", ")}`);
      }
      (cond.ifFields ??= {})[field] = part.slice(eq + 1).trim();
    }
  }
  return cond;
}
