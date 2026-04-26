import { readFileSync, existsSync } from "fs";
import { join } from "path";
import yaml from "js-yaml";

export interface TktConfig {
  project: { name: string; repo: string };
  team: string[];
  components: string[];
  labels: string[];
  environments: string[];
  severities: string[];
  priorities: string[];
  types: string[];
  statuses: string[];
  defaults: {
    severity: string;
    priority: string;
    environment: string;
    type: string;
    reporter?: string;
  };
}

export function findRoot(start = process.cwd()): string {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".tickets", "config.yml"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) throw new Error("No .tickets/config.yml found. Run: tkt init");
    dir = parent;
  }
}

export function loadConfig(root?: string): TktConfig {
  const r = root ?? findRoot();
  const raw = readFileSync(join(r, ".tickets", "config.yml"), "utf8");
  return yaml.load(raw) as TktConfig;
}

export function toYadList(values: string[], defaultVal?: string): string {
  return values
    .map((v) => (v === defaultVal ? `^${v}` : v))
    .join("!");
}
