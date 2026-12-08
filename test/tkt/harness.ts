import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { commitAll, git, tempDir } from "../ledger/helpers";

export { cleanup, commitAll, git, gitTry, tempDir } from "../ledger/helpers";

// Runs tkt as a separate process, like an agent would. TKT_BIN=/path/to/tkt
// runs the compiled binary instead of the sources (docs/factory-contract.md §12).
const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const CMD = process.env.TKT_BIN ? [process.env.TKT_BIN] : [process.execPath, CLI];

export const CONFIG = `project: {name: test, repo: o/r}
team: [alice]
components: [Frontend, Auth, API]
labels: [regression, mobile]
environments: [Production, Dev]
severities: [Blocker, Critical, Major, Minor, Trivial]
priorities: [P0, P1, P2, P3]
types: [Bug, UX, Feature, Task]
statuses: [open, in-progress, review, closed, wontfix]
defaults: {severity: Major, priority: P2, environment: Dev, type: Feature}
`;

/** A git repository on main with .tickets/config.yml committed. */
export function project(config = CONFIG): string {
  const d = tempDir("tkt-");
  git(d, "init", "-q", "-b", "main");
  mkdirSync(join(d, ".tickets", "templates"), { recursive: true });
  writeFileSync(join(d, ".tickets", "config.yml"), config);
  writeFileSync(join(d, ".tickets", ".gitignore"), ".view/\n.live/\n*.tmp\n");
  commitAll(d, "init");
  return d;
}

/** A worktree of `repo` on a new branch. */
export function worktree(repo: string, branch: string): string {
  const wt = join(tempDir("tkt-wt-"), branch);
  git(repo, "worktree", "add", "-q", "-b", branch, wt);
  return wt;
}

export interface Run { code: number; out: string; err: string; json: any; errJson: any }

export interface Opts { actor?: string | null; stdin?: string; env?: Record<string, string> }

export function spawn(cwd: string, args: string[], opts: Opts = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...opts.env };
  if (opts.actor === null) delete env.TKT_ACTOR;
  else env.TKT_ACTOR = opts.actor ?? "tester";
  return Bun.spawn([...CMD, ...args], {
    cwd, env,
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe", stderr: "pipe",
  });
}

export async function tkt(cwd: string, args: string[], opts: Opts = {}): Promise<Run> {
  const p = spawn(cwd, args, opts);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const parse = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
  return { code, out, err, json: parse(out), errJson: parse(err.trim().split("\n").pop() ?? "") };
}

/** Like tkt, but the command must succeed; returns parsed JSON (adds --json). */
export async function ok(cwd: string, args: string[], opts: Opts = {}): Promise<any> {
  const r = await tkt(cwd, [...args, "--json"], opts);
  if (r.code !== 0) throw new Error(`tkt ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.json;
}

export async function newTicket(cwd: string, extra: string[] = [], opts: Opts = {}): Promise<string> {
  return (await ok(cwd, ["new", "bug", "--title", "T", ...extra], opts)).id;
}
