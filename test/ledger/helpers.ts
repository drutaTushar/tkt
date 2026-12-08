import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export const DRIVER = join(import.meta.dir, "driver.ts");
const BUN = process.execPath;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir(),
};

export function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: GIT_ENV });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.exitCode}): ${r.stderr.toString()}${r.stdout.toString()}`);
  }
  return r.stdout.toString();
}

/** git that is allowed to fail; returns exit code and output. */
export function gitTry(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], { cwd, env: GIT_ENV });
  return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
}

const temps: string[] = [];
export function tempDir(prefix = "ledger-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}
export function cleanup(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** New repository on branch main with one empty commit. */
export function newRepo(): string {
  const d = tempDir();
  git(d, "init", "-q", "-b", "main");
  git(d, "commit", "-q", "--allow-empty", "-m", "init");
  return d;
}

export function commitAll(cwd: string, msg: string): void {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", msg);
}

export interface Run { code: number; out: string; err: string; json: any }

export async function drive(cwd: string, args: string[], env: Record<string, string> = {}): Promise<Run> {
  const p = Bun.spawn([BUN, DRIVER, ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let json: any;
  try { json = JSON.parse(out.trim().split("\n").pop() ?? ""); } catch {}
  return { code, out, err, json };
}

export function driveSync(cwd: string, args: string[], env: Record<string, string> = {}): Run {
  const r = Bun.spawnSync([BUN, DRIVER, ...args], { cwd, env: { ...process.env, ...env } });
  const out = r.stdout.toString();
  let json: any;
  try { json = JSON.parse(out.trim().split("\n").pop() ?? ""); } catch {}
  return { code: r.exitCode ?? -1, out, err: r.stderr.toString(), json };
}
