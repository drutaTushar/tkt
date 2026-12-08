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
  workflow?: Partial<Workflow>;
}

/** How claims move tickets between statuses (docs/tkt-v2-spec.md §2). */
export interface Workflow {
  /** Statuses a ticket can be claimed from. */
  claimable: string[];
  /** Status a claim sets. */
  claimed: string;
  /** Status a release sets. */
  released: string;
  /** Finished statuses: dependencies in one of these no longer block. */
  done: string[];
  /** Writes fail unless TKT_ACTOR is set. */
  require_actor: boolean;
}

/** The workflow section with defaults filled in, checked against the configured statuses. */
export function workflowOf(cfg: TktConfig): Workflow {
  const st = cfg.statuses ?? [];
  const has = (s: string) => st.includes(s);
  const w = cfg.workflow ?? {};
  const claimable = w.claimable ?? [has("open") ? "open" : st[0] ?? "open"];
  const wf: Workflow = {
    claimable,
    claimed: w.claimed ?? (has("in-progress") ? "in-progress" : st[1] ?? claimable[0]!),
    released: w.released ?? claimable[0]!,
    done: w.done ?? (["closed", "wontfix", "done"].filter(has).length ? ["closed", "wontfix", "done"].filter(has) : st.slice(-1)),
    require_actor: w.require_actor === true || String(w.require_actor) === "true",
  };
  for (const s of [...wf.claimable, wf.claimed, wf.released, ...wf.done]) {
    if (st.length && !has(s)) throw new Error(`config.yml workflow: "${s}" is not one of the statuses (${st.join(", ")})`);
  }
  return wf;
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
