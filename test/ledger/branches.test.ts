import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { shardOf } from "../../src/ledger/event";
import { locateRepo, readRefs, readRefsWithGit, remoteDefault } from "../../src/ledger/git";
import { Ledger, LedgerConflict } from "../../src/ledger/ledger";
import { cleanup, commitAll, drive, git, newRepo, tempDir } from "./helpers";

afterAll(cleanup);

// The live view also counts committed events on branches no worktree has
// checked out: every local branch, and origin's default branch. A branch
// already reachable from a checked-out HEAD (or, a local one, from
// origin/main) is not indexed separately.

const S = "20261208-0000beef";
const open = (top: string, actor = "tester") => Ledger.open({ dir: join(top, ".tickets"), actor });
const refsOf = (l: Ledger) => (l.db.query("SELECT name FROM refs ORDER BY name").all() as any[]).map((r) => r.name);
const CREATE = { op: "create", set: { title: "fix login", status: "open", assignee: "" } };
const claim = (who: string) => ({ op: "claim", set: { status: "in-progress", assignee: who } });
const IF_OPEN = { ifFields: { status: "open", assignee: "" } };

/** A ticket on main, pushed to a bare origin; `main` is a clone of it, `gh` stands in for GitHub's merge button. */
function project() {
  const seed = newRepo();
  const l = open(seed, "human");
  l.append(S, CREATE, { create: true });
  l.close();
  commitAll(seed, "create");
  const origin = join(tempDir(), "origin.git");
  git(seed, "clone", "-q", "--bare", seed, origin);
  const main = join(tempDir(), "main"), gh = join(tempDir(), "gh");
  git(seed, "clone", "-q", origin, main);
  git(seed, "clone", "-q", origin, gh);
  return { main, gh };
}

/** One repository with a ticket committed on main. */
function repo() {
  const r = newRepo();
  const l = open(r, "human");
  l.append(S, CREATE, { create: true });
  commitAll(r, "create");
  return { r, l };
}

describe("branches that are not checked out", () => {
  test("factory flow: claim in a worktree, push, remove the worktree, merge on the remote, pull: the claim never disappears", () => {
    const { main, gh } = project();
    const lm = open(main, "human");
    const c0 = lm.changes().cursor;

    const wt1 = join(tempDir(), "wt1");
    git(main, "worktree", "add", "-q", "-b", "agent1", wt1);
    const a = open(wt1, "agent1");
    const claimed = a.append(S, claim("agent1"), IF_OPEN);
    a.append(S, { op: "update", set: { status: "review" } });
    commitAll(wt1, "fix + ticket");
    git(wt1, "push", "-q", "origin", "agent1");
    const scratch = a.append(S, { op: "comment", body: "never committed" });
    a.close();
    git(main, "worktree", "remove", "--force", wt1);

    // The worktree is gone; branch agent1 still holds the committed events.
    let v = lm.read(S)!;
    expect([v.fields.status!.value, v.fields.assignee!.value]).toEqual(["review", "agent1"]);
    expect(v.where[claimed.id]).toEqual([{ top: "", branch: "agent1" }]);
    expect(refsOf(lm)).toEqual(["refs/heads/agent1"]);
    // Only the uncommitted comment left the live view.
    expect(lm.changes(c0).rows.filter((r) => r.kind === "remove").map((r) => r.event)).toEqual([scratch.id]);

    // A second agent cannot claim it.
    const wt2 = join(tempDir(), "wt2");
    git(main, "worktree", "add", "-q", "-b", "agent2", wt2);
    expect(() => open(wt2, "agent2").append(S, claim("agent2"), IF_OPEN)).toThrow(LedgerConflict);
    git(main, "worktree", "remove", wt2);
    git(main, "branch", "-q", "-D", "agent2");

    // The pull request is merged on the remote; main fetches but does not pull yet.
    git(gh, "fetch", "-q");
    git(gh, "merge", "-q", "--no-ff", "--no-edit", "origin/agent1");
    git(gh, "push", "-q", "origin", "main");
    git(main, "fetch", "-q");
    const c1 = lm.changes().cursor;
    v = lm.read(S)!;
    expect(v.fields.status!.value).toBe("review");
    expect(refsOf(lm)).toEqual(["refs/remotes/origin/main"]); // agent1 is inside origin/main now
    expect(v.where[claimed.id]).toEqual([{ top: "", branch: "origin/main" }]);

    git(main, "pull", "-q", "--no-rebase", "--no-edit");
    v = lm.read(S)!;
    expect(v.fields.status!.value).toBe("review");
    expect(refsOf(lm)).toEqual([]); // everything is in main's own history
    expect(v.where[claimed.id]!.map((w) => w.branch)).toEqual(["main"]);
    expect(lm.changes(c1).rows).toEqual([]); // nothing ever left or re-entered the live view
  });

  test("shared checkout: changes committed on a feature branch stay live on main; deleting the branch abandons them", () => {
    const { r, l } = repo();
    git(r, "checkout", "-q", "-b", "feature");
    const u = l.append(S, { op: "update", set: { status: "review" } });
    commitAll(r, "feature work");
    git(r, "checkout", "-q", "main");

    let v = l.read(S)!;
    expect(v.fields.status!.value).toBe("review");
    expect(v.where[u.id]).toEqual([{ top: "", branch: "feature" }]);
    expect(l.read(S, { scope: "branch" })!.fields.status!.value).toBe("open");

    // A write on main saw the feature branch's change.
    const m = l.append(S, { op: "update", set: { priority: "high" } });
    expect(m.state.heads).toEqual([m.id]);
    const c = l.changes().cursor;

    git(r, "branch", "-q", "-D", "feature");
    v = l.read(S)!;
    expect(v.fields.status!.value).toBe("open");
    expect(v.fields.priority!.value).toBe("high");
    expect(v.missing).toEqual([u.id]); // m still names it as a parent; that is tolerated
    expect(l.changes(c).rows.map((x) => [x.kind, x.event])).toEqual([["remove", u.id]]);
  });

  test("a merged branch is not indexed, so reverting it on main takes effect while the branch still exists", () => {
    const { r, l } = repo();
    git(r, "checkout", "-q", "-b", "feature");
    l.append(S, { op: "update", set: { status: "review" } });
    commitAll(r, "feature work");
    git(r, "checkout", "-q", "main");
    git(r, "merge", "-q", "--ff-only", "feature");
    expect(l.read(S)!.fields.status!.value).toBe("review");
    expect(refsOf(l)).toEqual([]);

    git(r, "revert", "--no-edit", "HEAD");
    expect(l.read(S)!.fields.status!.value).toBe("open");
    expect(refsOf(l)).toEqual([]);
  });

  test("an unmerged branch contributes only what it added: an inherited event that main reverted stays reverted (as a merge would)", () => {
    const { r, l } = repo();
    l.append(S, { op: "update", set: { status: "review" } });
    commitAll(r, "u1");
    git(r, "checkout", "-q", "-b", "old"); // forks with u1 in it
    const o1 = l.append(S, { op: "update", set: { priority: "high" } });
    commitAll(r, "o1");
    git(r, "checkout", "-q", "main");
    git(r, "revert", "--no-edit", "HEAD"); // main drops u1

    const live = l.read(S)!;
    expect(live.fields.status!.value).toBe("open");   // u1 does not come back through branch old
    expect(live.fields.priority!.value).toBe("high"); // old's own change does count
    expect(Object.keys(live.where).filter((id) => live.where[id]!.some((w) => w.branch === "old"))).toEqual([o1.id]);

    git(r, "merge", "-q", "--no-edit", "old");
    const merged = l.read(S, { scope: "branch" })!;
    expect(merged.fields).toEqual(live.fields);
  });

  test("a branch with unrelated history (no merge base) contributes all of its events", () => {
    const { r, l } = repo();
    git(r, "checkout", "-q", "--orphan", "imported");
    git(r, "rm", "-rq", "--cached", ".");
    git(r, "clean", "-fdq");
    const other = "20261208-0000cafe";
    l.append(other, { op: "create", set: { title: "imported" } }, { create: true });
    commitAll(r, "imported tickets");
    git(r, "checkout", "-q", "main");
    expect(l.read(other)!.fields.title!.value).toBe("imported");
    expect(l.read(S)!.fields.status!.value).toBe("open");
    expect(refsOf(l)).toEqual(["refs/heads/imported"]);
  });

  test("after a squash merge the branch stays indexed until deleted; its events are the same files, so nothing changes", () => {
    const { r, l } = repo();
    git(r, "checkout", "-q", "-b", "feature");
    const u = l.append(S, { op: "update", set: { status: "review" } });
    commitAll(r, "feature work");
    git(r, "checkout", "-q", "main");
    git(r, "merge", "-q", "--squash", "feature");
    git(r, "commit", "-q", "-m", "squash feature");

    const v = l.read(S)!;
    expect(v.fields.status!.value).toBe("review");
    expect(refsOf(l)).toEqual(["refs/heads/feature"]);
    expect(v.where[u.id]!.map((w) => w.branch).sort()).toEqual(["feature", "main"]);
    const c = l.changes().cursor;

    git(r, "branch", "-q", "-D", "feature");
    expect(l.read(S)!.fields.status!.value).toBe("review");
    expect(refsOf(l)).toEqual([]);
    expect(l.changes(c).rows).toEqual([]);
  });

  test("without refs/remotes/origin/HEAD, origin/main is the default branch", () => {
    const { main, gh } = project();
    git(main, "remote", "set-head", "origin", "-d");
    const lg = open(gh, "elsewhere");
    lg.append(S, { op: "update", set: { status: "review" } });
    commitAll(gh, "remote work");
    git(gh, "push", "-q", "origin", "main");
    git(main, "fetch", "-q");

    const lm = open(main);
    expect(lm.read(S)!.fields.status!.value).toBe("review");
    expect(refsOf(lm)).toEqual(["refs/remotes/origin/main"]);
    expect(lm.read(S, { scope: "branch" })!.fields.status!.value).toBe("open");
  });

  test("remote default branch: origin/HEAD's target, else main, else master", () => {
    const oid = "a".repeat(40);
    expect(remoteDefault(new Map([
      ["refs/remotes/origin/HEAD", "ref: refs/remotes/origin/dev"], ["refs/remotes/origin/dev", oid], ["refs/remotes/origin/main", oid],
    ]))).toBe("refs/remotes/origin/dev");
    expect(remoteDefault(new Map([["refs/remotes/origin/master", oid], ["refs/remotes/origin/main", oid]]))).toBe("refs/remotes/origin/main");
    expect(remoteDefault(new Map([["refs/remotes/origin/master", oid]]))).toBe("refs/remotes/origin/master");
    expect(remoteDefault(new Map([["refs/remotes/origin/feature", oid]]))).toBeNull();
  });

  test("refs are read from git's files (loose and packed), the same as git for-each-ref reports", () => {
    const { main } = project();
    git(main, "branch", "x/nested");
    git(main, "branch", "packed-one");
    git(main, "pack-refs", "--all");
    git(main, "branch", "loose-after");
    git(main, "commit", "-q", "--allow-empty", "-m", "move main"); // loose main overrides packed main
    const cd = locateRepo(main)!.commonDir;
    const sorted = (m: Map<string, string>) => [...m].sort();
    expect(sorted(readRefs(cd))).toEqual(sorted(readRefsWithGit(cd)));
    expect(readRefs(cd).get("refs/remotes/origin/HEAD")).toBe("ref: refs/remotes/origin/main");
    expect(readRefs(cd).has("refs/heads/x/nested")).toBe(true);
    git(main, "branch", "-q", "-D", "packed-one");
    expect(readRefs(cd).has("refs/heads/packed-one")).toBe(false);
  });

  test("a malformed event committed on a branch is reported and ignored; the rest of the branch is indexed", () => {
    const { r, l } = repo();
    git(r, "checkout", "-q", "-b", "feature");
    const u = l.append(S, { op: "update", set: { status: "review" } });
    const bad = join(r, ".tickets", shardOf(S), S, "20261208T120000.000Z-hand-0badf00d.md");
    mkdirSync(join(r, ".tickets", shardOf(S), S), { recursive: true });
    writeFileSync(bad, "not an event\n");
    commitAll(r, "feature work");
    git(r, "checkout", "-q", "main");

    const warnings = l.refresh();
    expect(warnings.some((w) => w.startsWith(`feature:.tickets/${shardOf(S)}/${S}/20261208T120000.000Z-hand-0badf00d.md`))).toBe(true);
    const v = l.read(S)!;
    expect(v.fields.status!.value).toBe("review");
    expect(Object.keys(v.where)).toContain(u.id);
  });

  test("12 processes reading at once right after a fetch: all agree, the branch is indexed once", async () => {
    const { main, gh } = project();
    open(main).read(S); // settle the index before the remote moves
    const lg = open(gh, "elsewhere");
    lg.append(S, { op: "update", set: { status: "review" } });
    commitAll(gh, "remote work");
    git(gh, "push", "-q", "origin", "main");
    git(main, "fetch", "-q");

    const runs = await Promise.all(Array.from({ length: 12 }, () => drive(main, ["read", S])));
    expect(runs.map((x) => x.code)).toEqual(Array(12).fill(0));
    expect(runs.every((x) => x.json.fields.status.value === "review")).toBe(true);
    const lm = open(main);
    expect(refsOf(lm)).toEqual(["refs/remotes/origin/main"]);
    expect(lm.changes().rows.filter((x) => x.kind === "add").length).toBe(2); // create + the remote update, once each
  }, 30_000);
});
