import { readFileSync } from "fs";
import { basename, join, relative } from "path";
import { loadConfig, toYadList, findRoot } from "../config";
import { TktError } from "../errors";
import { findAllTickets } from "../id";
import { parse } from "../markdown";

export function cmdConfig(args: string[]) {
  const sub = args[0];

  if (sub === "get") {
    const field = args[1] as keyof ReturnType<typeof loadConfig>;
    const flag = args[2];
    const root = findRoot();
    const cfg = loadConfig(root);

    const value = cfg[field];
    if (!Array.isArray(value)) {
      console.log(String(value ?? ""));
      return;
    }

    if (flag === "--yad") {
      const defaultVal = (cfg.defaults as any)[String(field).replace(/s$/, "")] ?? undefined;
      console.log(toYadList(value, defaultVal));
    } else {
      value.forEach((v) => console.log(v));
    }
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

  throw new TktError("Usage: tkt config get <field> [--yad] | validate | dump");
}

function cmdValidate() {
  const root = findRoot();
  const cfg = loadConfig(root);
  const ticketsDir = join(root, ".tickets");
  const files = findAllTickets(ticketsDir);
  const seen = new Map<string, string>();
  let errors = 0;
  let warnings = 0;

  for (const path of files) {
    const file = relative(root, path);
    let ticket;
    try {
      ticket = parse(readFileSync(path, "utf8"));
    } catch (e: any) {
      console.error(`${file}: ${e.message}`);
      errors++;
      continue;
    }
    for (const w of ticket.warnings ?? []) { console.error(`${file}: warning: ${w}`); warnings++; }
    if (basename(path, ".md") !== ticket.id) { console.error(`${file}: file name does not match id "${ticket.id}"`); errors++; }
    if (seen.has(ticket.id)) { console.error(`${file}: duplicate id ${ticket.id} (also in ${seen.get(ticket.id)})`); errors++; }
    seen.set(ticket.id, file);

    const checks: [string, string[]][] = [
      ["component", cfg.components],
      ["severity", cfg.severities],
      ["priority", cfg.priorities],
      ["type", cfg.types],
      ["status", cfg.statuses],
      ["environment", cfg.environments],
    ];
    for (const [field, allowed] of checks) {
      const val = (ticket as any)[field];
      if (val && !allowed.includes(val)) {
        console.error(`${file}: invalid ${field} "${val}" (allowed: ${allowed.join(", ")})`);
        errors++;
      }
    }
    for (const label of ticket.labels) {
      if (label && !cfg.labels.includes(label)) {
        console.error(`${file}: unknown label "${label}" (allowed: ${cfg.labels.join(", ")})`);
        errors++;
      }
    }
  }

  const summary = `${files.length} ticket(s) checked, ${errors} error(s), ${warnings} warning(s).`;
  if (errors === 0) {
    console.log(summary);
  } else {
    throw new TktError(summary);
  }
}
