import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";

// Locate the repository and its worktrees by reading git's own files — no
// `git` process per command. Layout (git ≥ 2.5):
//   main worktree:   <top>/.git/                 (= common dir)
//   linked worktree: <top>/.git  file "gitdir: <common>/worktrees/<name>"
//                    <common>/worktrees/<name>/commondir  → "../.."
//                    <common>/worktrees/<name>/gitdir     → "<top>/.git"

export interface Repo {
  /** Top directory of the current worktree. */
  top: string;
  /** This worktree's private git dir (HEAD, index). */
  gitDir: string;
  /** Directory shared by all worktrees of the repository. */
  commonDir: string;
}

export interface Worktree {
  /** Worktree directory, or "" for a branch that no worktree has checked out. */
  top: string;
  /** Branch name ("origin/main" for the remote's), "detached@<sha8>", or "" if unknown. */
  branch: string;
  /** Full commit id when HEAD is detached. */
  detached?: string;
}

export const OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function locateRepo(start: string): Repo | null {
  let dir = resolve(start);
  for (;;) {
    const dotgit = join(dir, ".git");
    if (existsSync(dotgit)) {
      const st = statSync(dotgit);
      if (st.isDirectory()) return { top: real(dir), gitDir: real(dotgit), commonDir: real(dotgit) };
      const m = readFileSync(dotgit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
      if (m) {
        const gitDir = real(abs(dir, m[1]!));
        const cd = join(gitDir, "commondir");
        const commonDir = existsSync(cd) ? real(abs(gitDir, readFileSync(cd, "utf8").trim())) : gitDir;
        return { top: real(dir), gitDir, commonDir };
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Every worktree of the repository that currently exists on disk. */
export function listWorktrees(repo: Repo): Worktree[] {
  const out: Worktree[] = [];
  const mainDotGit = join(dirname(repo.commonDir), ".git");
  if (existsSync(mainDotGit) && real(mainDotGit) === repo.commonDir) {
    out.push({ top: dirname(repo.commonDir), ...readHead(repo.commonDir) });
  }
  const wtDir = join(repo.commonDir, "worktrees");
  let names: string[] = [];
  try { names = readdirSync(wtDir); } catch {}
  for (const name of names.sort()) {
    try {
      const gd = join(wtDir, name);
      const dotgit = abs(gd, readFileSync(join(gd, "gitdir"), "utf8").trim());
      if (!existsSync(dotgit)) continue; // prunable: worktree directory was deleted
      out.push({ top: real(dirname(dotgit)), ...readHead(gd) });
    } catch {}
  }
  if (!out.some((w) => w.top === repo.top)) out.push({ top: repo.top, ...readHead(repo.gitDir) });
  return out;
}

export function headBranch(gitDir: string): string {
  return readHead(gitDir).branch;
}

function readHead(gitDir: string): { branch: string; detached?: string } {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (m) return { branch: m[1]! };
    if (OID_RE.test(head)) return { branch: `detached@${head.slice(0, 8)}`, detached: head };
  } catch {}
  return { branch: "" };
}

// ── Branches ──────────────────────────────────────────────────────────────
//
// Refs are read from git's files (loose refs override packed-refs), without a
// `git` process, except in repositories that use the reftable format. Reading
// objects (trees, event blobs) needs git; the ledger does that only when a
// ref moved.

export const REMOTE = "origin";

/** Local branches and the remote's refs: full ref name → commit id, or "ref: <target>" for a symbolic ref. */
export function readRefs(commonDir: string): Map<string, string> {
  if (existsSync(join(commonDir, "reftable"))) return readRefsWithGit(commonDir);
  const out = new Map<string, string>();
  const ours = (n: string) => n.startsWith("refs/heads/") || n.startsWith(`refs/remotes/${REMOTE}/`);
  try {
    for (const line of readFileSync(join(commonDir, "packed-refs"), "utf8").split("\n")) {
      const m = /^([0-9a-f]+) (refs\/\S+)$/.exec(line);
      if (m && OID_RE.test(m[1]!) && ours(m[2]!)) out.set(m[2]!, m[1]!);
    }
  } catch {}
  const walk = (rel: string) => {
    let ents: Dirent[] = [];
    try { ents = readdirSync(join(commonDir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const name = `${rel}/${e.name}`;
      if (e.isDirectory()) { walk(name); continue; }
      if (e.name.endsWith(".lock")) continue;
      try {
        const v = readFileSync(join(commonDir, name), "utf8").trim();
        if (OID_RE.test(v)) out.set(name, v);
        else if (/^ref: refs\//.test(v)) out.set(name, v);
      } catch {}
    }
  };
  walk("refs/heads");
  walk(`refs/remotes/${REMOTE}`);
  return out;
}

/** Same as readRefs, through `git for-each-ref` (any ref storage format). */
export function readRefsWithGit(commonDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = runGit(commonDir, ["for-each-ref", "--format=%(objectname) %(refname) %(symref)", "refs/heads/", `refs/remotes/${REMOTE}/`]);
  for (const line of text.toString().split("\n")) {
    const [oid, name, sym] = line.split(" ");
    if (name) out.set(name, sym ? `ref: ${sym}` : oid!);
  }
  return out;
}

/** The remote's default branch: what refs/remotes/origin/HEAD points to, else origin/main, else origin/master. */
export function remoteDefault(refs: Map<string, string>): string | null {
  const head = refs.get(`refs/remotes/${REMOTE}/HEAD`);
  const target = head?.startsWith("ref: ") ? head.slice(5) : null;
  for (const n of [target, `refs/remotes/${REMOTE}/main`, `refs/remotes/${REMOTE}/master`]) {
    if (n && OID_RE.test(refs.get(n) ?? "")) return n;
  }
  return null;
}

/** "refs/heads/x" → "x", "refs/remotes/origin/main" → "origin/main". */
export function shortRef(name: string): string {
  return name.replace(/^refs\/(heads|remotes)\//, "");
}

/** Local branches and remote refs reachable from at least one of `commits` (--merged) or from none (--no-merged). */
export function refsByReach(commonDir: string, flag: "--merged" | "--no-merged", commits: string[]): Set<string> {
  const out = runGit(commonDir, ["for-each-ref", "--format=%(refname)", ...commits.map((c) => `${flag}=${c}`),
    "refs/heads/", `refs/remotes/${REMOTE}/`]);
  return new Set(out.toString().split("\n").filter(Boolean));
}

export interface GitObject { oid: string; type: string; data?: Buffer }

/** Look up many objects with one `git cat-file`. Missing ones are null. */
export function catFile(commonDir: string, specs: string[], withData: boolean): (GitObject | null)[] {
  if (!specs.length) return [];
  const out = runGit(commonDir, ["cat-file", withData ? "--batch" : "--batch-check"], specs.join("\n") + "\n");
  const res: (GitObject | null)[] = [];
  let pos = 0;
  for (let k = 0; k < specs.length; k++) {
    const nl = out.indexOf(10, pos);
    const m = /^([0-9a-f]+) (\S+) (\d+)$/.exec(out.toString("utf8", pos, nl));
    pos = nl + 1;
    if (!m) { res.push(null); continue; } // "<spec> missing" or "ambiguous"
    const o: GitObject = { oid: m[1]!, type: m[2]! };
    if (withData) { o.data = out.subarray(pos, pos + Number(m[3])); pos += Number(m[3]) + 1; }
    res.push(o);
  }
  return res;
}

/** Best common ancestor of `commit` and (a merge of) `others`, or null if there is none. */
export function mergeBase(commonDir: string, commit: string, others: string[]): string | null {
  if (!others.length) return null;
  return runGit(commonDir, ["merge-base", commit, ...others], undefined, [0, 1]).toString().trim() || null;
}

/** Files under `dir` in a commit: path relative to `dir` → blob id. */
export function lsTree(commonDir: string, commit: string, dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rec of runGit(commonDir, ["ls-tree", "-r", "-z", commit, "--", dir]).toString("utf8").split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [, type, oid] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    if (type === "blob" && path.startsWith(`${dir}/`)) out.set(path.slice(dir.length + 1), oid!);
  }
  return out;
}

/** Files under `dir` added between two commits: path relative to `dir` → blob id. */
export function addedFiles(commonDir: string, from: string, to: string, dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const recs = runGit(commonDir, ["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=A", from, to, "--", dir]).toString("utf8").split("\0");
  for (let i = 0; i + 1 < recs.length; i += 2) {
    const oid = recs[i]!.split(" ")[3]; // ":000000 100644 <old> <new> A"
    const path = recs[i + 1]!;
    if (oid && path.startsWith(`${dir}/`)) out.set(path.slice(dir.length + 1), oid);
  }
  return out;
}

export function runGit(commonDir: string, args: string[], input?: string, okCodes = [0]): Buffer {
  const r = Bun.spawnSync(["git", `--git-dir=${commonDir}`, "--literal-pathspecs", ...args], {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    // Reading the index must never fetch missing objects over the network (partial clones).
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  if (!okCodes.includes(r.exitCode!)) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim() || `exit code ${r.exitCode}`}`);
  return r.stdout as Buffer;
}

function abs(base: string, p: string): string {
  return isAbsolute(p) ? p : resolve(base, p);
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}
