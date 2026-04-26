import { loadConfig, toYadList, findRoot } from "../config";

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

  console.error("Usage: tkt config get <field> [--yad] | validate | dump");
  process.exit(1);
}

function cmdValidate() {
  const { readdirSync, readFileSync } = require("fs");
  const { join } = require("path");
  const { parse } = require("../markdown");
  const root = findRoot();
  const cfg = loadConfig(root);
  const ticketsDir = join(root, ".tickets");

  const files = readdirSync(ticketsDir).filter((f: string) => f.endsWith(".md"));
  let errors = 0;

  for (const file of files) {
    const ticket = parse(readFileSync(join(ticketsDir, file), "utf8"));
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

  if (errors === 0) {
    console.log(`All ${files.length} tickets valid.`);
  } else {
    console.error(`${errors} validation error(s).`);
    process.exit(1);
  }
}
