import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { findRoot, loadConfig } from "../config";
import { TktError } from "../errors";
import { EVENT_ID_RE, STREAM_RE, parseEvent, shardOf } from "../ledger/event";
import { SCALAR_FIELDS, Tickets, v1TicketFiles } from "../tickets";

export function cmdConfig(args: string[]) {
  const sub = args[0];

  if (sub === "get") {
    const field = args[1] as keyof ReturnType<typeof loadConfig>;
    if (!field || args.length > 2) throw new TktError("Usage: tkt config get <field>");
    const root = findRoot();
    const cfg = loadConfig(root);

    const value = cfg[field];
    if (!Array.isArray(value)) {
      console.log(String(value ?? ""));
      return;
    }

    value.forEach((v) => console.log(v));
    return;
  }

  if (sub === "validate") {
    cmdValidate();
    return;
  }

  if (sub === "dump") {
    const root = findRoot();
    const cfg = loadConfig(root);
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }

  throw new TktError("Usage: tkt config get <field> | validate | dump");
}

/**
 * Checks this checkout's record and the live view against config.yml:
 * errors are files tkt cannot read and values the config does not allow;
 * warnings are conflicts and fold problems (a merge should resolve them).
 */
function cmdValidate() {
  const t = Tickets.open({ allowV1: true });
  const { root, cfg, dir } = t; // opening already checked the workflow section
  let errors = 0, warnings = 0;
  const err = (m: string) => { console.error(m); errors++; };
  const wrn = (m: string) => { console.error(`warning: ${m}`); warnings++; };

  for (const [field, list] of [["severity", cfg.severities], ["priority", cfg.priorities], ["environment", cfg.environments], ["type", cfg.types]] as const) {
    const d = (cfg.defaults as any)?.[field];
    if (d && !(list ?? []).includes(d)) err(`config.yml: defaults.${field} "${d}" is not one of ${(list ?? []).join(", ")}`);
  }

  const v1 = v1TicketFiles(dir);
  if (v1.length) err(`${v1.length} ticket file(s) in the v1 format (e.g. .tickets/${v1[0]}). Run: tkt migrate`);

  // Every event file in this checkout must parse: these are what gets committed.
  let files = 0;
  for (const shard of readdirSync(dir)) {
    if (!/^[0-9a-f]$/.test(shard) || !isDir(join(dir, shard))) continue;
    for (const stream of readdirSync(join(dir, shard))) {
      const sdir = join(dir, shard, stream);
      if (!isDir(sdir)) continue;
      if (!STREAM_RE.test(stream) || shardOf(stream) !== shard) { err(`${relative(root, sdir)}: not a ticket directory`); continue; }
      for (const f of readdirSync(sdir)) {
        if (f.startsWith(".") || f.endsWith(".tmp")) continue;
        const file = join(sdir, f);
        if (!f.endsWith(".md") || !EVENT_ID_RE.test(f.slice(0, -3))) { err(`${relative(root, file)}: not an event file name`); continue; }
        files++;
        try { parseEvent(readFileSync(file, "utf8"), stream, f.slice(0, -3)); }
        catch (e: any) { err(`${relative(root, file)}: ${e.message}`); }
      }
    }
  }

  const all = t.all();
  const ids = new Set(all.map((x) => x.id));
  for (const x of all) {
    for (const f of SCALAR_FIELDS) {
      const val = x.fields[f];
      if (!val) continue;
      try { if (t.canonical(f, val) !== val) wrn(`${x.id}: ${f} "${val}" is spelled differently in config.yml`); }
      catch { err(`${x.id}: invalid ${f} "${val}"`); }
    }
    for (const l of x.sets.labels ?? []) if (!(cfg.labels ?? []).includes(l)) err(`${x.id}: unknown label "${l}"`);
    for (const d of x.sets.depends_on ?? []) if (!ids.has(d)) wrn(`${x.id}: depends on ${d}, which is not in the live view`);
    for (const [f, alts] of Object.entries(x.conflicts)) wrn(`${x.id}: ${f} is conflicted (${alts.map((a) => `"${a.value}" by ${a.actor}`).join(", ")})`);
    for (const w of x.warnings) wrn(`${x.id}: ${w}`);
  }

  const summary = `${all.length} ticket(s), ${files} event file(s) here checked: ${errors} error(s), ${warnings} warning(s).`;
  if (errors) throw new TktError(summary);
  console.log(summary);
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
