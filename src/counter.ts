import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";

interface Counters {
  [type: string]: number;
}

const TYPE_PREFIX: Record<string, string> = {
  bug: "BUG",
  regression: "BUG",
  security: "SEC",
  performance: "PERF",
  ux: "UX",
  build: "BLD",
  feature: "FEAT",
  task: "TASK",
};

export function typeToPrefix(type: string): string {
  return TYPE_PREFIX[type.toLowerCase()] ?? type.toUpperCase().slice(0, 4);
}

export function nextId(ticketsDir: string, type: string): string {
  const prefix = typeToPrefix(type);
  const counterFile = join(ticketsDir, ".counter");

  let counters: Counters = {};
  if (existsSync(counterFile)) {
    counters = JSON.parse(readFileSync(counterFile, "utf8"));
  }

  const next = (counters[prefix] ?? 0) + 1;
  counters[prefix] = next;
  writeFileSync(counterFile, JSON.stringify(counters, null, 2));

  return `${prefix}-${String(next).padStart(4, "0")}`;
}
