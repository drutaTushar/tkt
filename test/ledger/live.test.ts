import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { msFromTs } from "../../src/ledger/event";
import { Ledger, LedgerConflict, LedgerError } from "../../src/ledger/ledger";
import { cleanup, commitAll, drive, git, newRepo, tempDir } from "./helpers";

afterAll(cleanup);

const open = (top: string, actor = "tester", now?: () => number) => Ledger.open({ dir: join(top, ".tickets"), actor, now });

/** main + two linked worktrees on branches a and b, sharing one repository. */
function threeWorktrees() {
  const main = newRepo();
  const s = "20261208-00000001";
  const lm = open(main, "human");
  lm.append(s, { op: "create", set: { title: "t", status: "open", assignee: "" }, add: { labels: ["seed"] } }, { create: true });
  commitAll(main, "create");
  const A = join(tempDir(), "wt-a"), B = join(tempDir(), "wt-b");
  git(main, "worktree", "add", "-q", "-b", "a", A);
  git(main, "worktree", "add", "-q", "-b", "b", B);
  return { main, A, B, s, lm, la: open(A, "agent-a"), lb: open(B, "agent-b") };
}

describe("two layers: committed files + one live store per repository", () => {
  test("the live store lives in the git common dir, shared by all worktrees, never in a working tree", () => {
    const { main, A, B, lm, la, lb } = threeWorktrees();
    expect(la.livePath).toBe(lm.livePath);
    expect(lb.livePath).toBe(lm.livePath);
    expect(lm.livePath.startsWith(join(main, ".git"))).toBe(true);
    for (const wt of [main, A, B]) expect(git(wt, "status", "--porcelain").trim()).toBe("");
  });

  test("live view = union of every worktree; branch view = this checkout; events say where they are", () => {
    const { s, lm, la, lb } = threeWorktrees();
    const a1 = la.append(s, { op: "update", set: { status: "in-progress", assignee: "agent-a" } });

    const live = lb.read(s)!;
    expect(live.fields.status!.value).toBe("in-progress");
    expect(live.where[a1.id]!.map((w) => w.branch)).toEqual(["a"]);
    expect(lb.read(s, { scope: "branch" })!.fields.status!.value).toBe("open");
    expect(lm.read(s, { scope: "branch" })!.fields.status!.value).toBe("open");

    // B writes after seeing A's change: parents = live heads ∪ B's branch heads
    const b1 = lb.append(s, { op: "update", set: { status: "review" } });
    const ev = lb.read(s)!.events.find((e) => e.id === b1.id)!;
    expect(ev.parents).toContain(a1.id);
    expect(ev.parents).toContain(lb.read(s, { scope: "branch" })!.events[0]!.id);
    expect(lb.read(s, { scope: "branch" })!.conflicts).toEqual([]);   // no false conflict on B alone
    expect(lb.read(s)!.conflicts).toEqual([]);                        // nor in the live view
    expect(lb.read(s, { scope: "branch" })!.missing).toEqual([a1.id]); // A's event is not on branch b
  });

  test("the live view predicts the merge: after merging every branch, main's branch view equals it, and nothing changes live", () => {
    const { main, A, B, s, lm, la, lb } = threeWorktrees();
    const vals = ["open", "in-progress", "review", "closed"];
    for (let i = 0; i < 30; i++) {
      const l = i % 2 ? la : lb;
      const k = Math.random();
      if (k < 0.5) l.append(s, { op: "update", set: { status: vals[i % 4]! } });
      else if (k < 0.7) l.append(s, { op: "update", add: { labels: [`l${i % 5}`] } });
      else if (k < 0.8) l.append(s, { op: "update", remove: { labels: ["seed"] } });
      else l.append(s, { op: "comment", body: `note ${i}` });
    }
    commitAll(A, "a work");
    commitAll(B, "b work");
    const live = lm.read(s)!;
    const cursor = lm.changes().cursor;

    git(main, "merge", "-q", "--no-edit", "a");
    git(main, "merge", "-q", "--no-edit", "b");
    const merged = lm.read(s, { scope: "branch" })!;
    for (const k of ["fields", "sets", "heads", "conflicts", "count"] as const) expect(merged[k]).toEqual(live[k]);
    expect(lm.changes(cursor).rows).toEqual([]); // merging moved files, not facts
    expect(lm.read(s)!.rev).toBe(live.rev);
  });

  test("branch switches and removed worktrees are detected; committed events stay live while their branch exists", () => {
    const { main, A, s, lm, la } = threeWorktrees();
    const a1 = la.append(s, { op: "update", set: { status: "in-progress" } });
    commitAll(A, "a1");
    const c0 = lm.changes().cursor;

    git(A, "checkout", "-q", "-b", "a-other", "main"); // a1 leaves the checkout…
    let v = lm.read(s)!;
    expect(v.fields.status!.value).toBe("in-progress"); // …but branch a still has it
    expect(v.where[a1.id]).toEqual([{ top: "", branch: "a" }]);
    expect(lm.changes(c0).rows).toEqual([]);

    git(A, "checkout", "-q", "a"); // and comes back
    expect(lm.read(s)!.where[a1.id]!.map((w) => [w.top !== "", w.branch])).toEqual([[true, "a"]]);

    git(main, "merge", "-q", "--no-edit", "a");
    git(main, "worktree", "remove", A);
    v = lm.read(s)!;
    expect(v.fields.status!.value).toBe("in-progress"); // on main now
    expect(v.where[a1.id]!.map((w) => w.branch)).toEqual(["main"]); // a is merged into main: not indexed again
    expect(lm.changes(c0).rows).toEqual([]);
  });

  test("files deleted by hand and malformed files are noticed and reported, the rest still works", () => {
    const r = newRepo();
    const l = open(r);
    const s = "20261208-00000002";
    l.append(s, { op: "create", set: { status: "open" } }, { create: true });
    const e1 = l.append(s, { op: "update", set: { status: "closed" } });
    unlinkSync(e1.path);
    expect(l.read(s)!.fields.status!.value).toBe("open");
    const dir = dirname(e1.path);
    writeFileSync(join(dir, "notes.md"), "stray");
    writeFileSync(join(dir, "20261208T000000.000Z-x-00000000.md"), "garbage");
    const warnings = l.refresh();
    expect(warnings.some((w) => w.includes("notes.md"))).toBe(true);
    expect(warnings.some((w) => w.includes("missing frontmatter"))).toBe(true);
    expect(l.read(s)!.count).toBe(1);
  });

  test("works without git: the live store sits inside the ledger dir and is ignored by scans", () => {
    const d = tempDir();
    const l = Ledger.open({ dir: join(d, ".tickets"), actor: "solo" });
    expect(l.repo).toBeNull();
    l.append("s1", { op: "create", set: { x: "1" } }, { create: true });
    expect(l.livePath).toBe(join(d, ".tickets", ".live", "live.db"));
    expect(l.read("s1")!.fields.x!.value).toBe("1");
    expect(l.list().length).toBe(1);
  });
});

describe("conditional writes (CAS) and revs", () => {
  test("rev is the feed position of the stream's last change: monotonic, changes on every change", () => {
    const r = newRepo();
    const l = open(r);
    const s = "20261208-00000003";
    const r1 = l.append(s, { op: "create", set: { status: "open" } }, { create: true }).rev;
    const r2 = l.append(s, { op: "comment", body: "hi" }).rev;
    l.append("20261208-00000004", { op: "create" }, { create: true });
    const r3 = l.append(s, { op: "update", set: { status: "x" } }).rev;
    expect(r1).toBeLessThan(r2);
    expect(r2).toBeLessThan(r3);
    expect(l.read(s)!.rev).toBe(r3);
  });

  test("--if-rev: a stale write is refused with what changed since; the fresh one succeeds", () => {
    const r = newRepo();
    const l = open(r, "a");
    const s = "20261208-00000005";
    const { rev } = l.append(s, { op: "create", set: { status: "open" } }, { create: true });
    open(r, "b").append(s, { op: "update", set: { status: "closed" }, body: "dup of #12" });
    let err: any;
    try { l.append(s, { op: "update", set: { status: "in-progress" } }, { ifRev: rev }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(LedgerConflict);
    expect(err.code).toBe(3);
    expect(err.message).toContain(`you expected rev ${rev}`);
    expect(err.message).toContain('b update status="closed"');
    const now = l.read(s)!;
    expect(l.append(s, { op: "update", set: { status: "open" } }, { ifRev: now.rev }).rev).toBeGreaterThan(now.rev);
  });

  test("--if field=value, create-once, not-found", () => {
    const r = newRepo();
    const l = open(r);
    const s = "20261208-00000006";
    l.append(s, { op: "create", set: { status: "open", assignee: "" } }, { create: true });
    expect(() => l.append(s, { op: "create" }, { create: true })).toThrow(LedgerConflict);
    l.append(s, { op: "claim", set: { assignee: "me" } }, { ifFields: { status: "open", assignee: "" } });
    expect(() => l.append(s, { op: "claim", set: { assignee: "you" } }, { ifFields: { assignee: "" } })).toThrow(/assignee is "me"/);
    let err: any;
    try { l.append("nope", { op: "x" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(LedgerError);
    expect(err.code).toBe(1);
  });

  test("batch: every condition is checked before anything is written", () => {
    const r = newRepo();
    const l = open(r);
    const [s1, s2] = ["20261208-00000007", "20261208-00000008"];
    l.batch([
      { stream: s1, draft: { op: "create", set: { status: "open" } }, cond: { create: true } },
      { stream: s2, draft: { op: "create", set: { status: "open" } }, cond: { create: true } },
    ]);
    const cursor = l.changes().cursor;
    expect(() => l.batch([
      { stream: s1, draft: { op: "link", add: { blocks: [s2] } } },
      { stream: s2, draft: { op: "link", add: { blocked_by: [s1] } }, cond: { ifFields: { status: "closed" } } },
    ])).toThrow(LedgerConflict);
    expect(l.changes(cursor).rows).toEqual([]);
    for (const s of [s1, s2]) {
      expect(l.read(s)!.count).toBe(1);
      expect(readdirSync(dirname(l.pathOf(s, "x"))).filter((f) => f.endsWith(".md")).length).toBe(1);
    }
    expect(() => l.batch([{ stream: s1, draft: { op: "a" } }, { stream: s1, draft: { op: "b" } }])).toThrow(/twice/);
  });

  test("a writer with a slow clock still orders after what it saw (hybrid logical clock)", () => {
    const r = newRepo();
    const s = "20261208-00000009";
    const fast = open(r, "fast", () => Date.now() + 3_600_000);
    const slow = open(r, "slow", () => Date.now() - 3_600_000);
    const e1 = fast.append(s, { op: "create", set: { x: "fast" } }, { create: true });
    const e2 = slow.append(s, { op: "update", set: { x: "slow" } });
    expect(msFromTs(e2.id.slice(0, 20))).toBeGreaterThan(msFromTs(e1.id.slice(0, 20)));
    expect(slow.read(s)!.fields.x!.value).toBe("slow");
  });
});

describe("change feed and signalling", () => {
  test("cursor paging, and a reset after the live store is rebuilt (revs keep increasing)", () => {
    const r = newRepo();
    const l = open(r);
    for (let i = 0; i < 5; i++) l.append(`2026120${i}-0000000a`, { op: "create" }, { create: true });
    const p1 = l.changes(undefined, 2);
    expect(p1.rows.length).toBe(2);
    const p2 = l.changes(p1.cursor, 100);
    expect(p2.rows.length).toBe(3);
    expect(l.changes(p2.cursor).rows).toEqual([]);
    const oldRev = l.read("20261200-0000000a")!.rev;

    l.rebuild();
    const after = l.changes(p2.cursor);
    expect(after.reset).toBe(true);
    expect(l.read("20261200-0000000a")!.rev).toBeGreaterThan(oldRev); // an old rev can never match again
    expect(l.list().length).toBe(5);
  });

  test("wait() wakes up when another writer appends, and times out otherwise", async () => {
    const r = newRepo();
    const l = open(r);
    l.append("20261208-0000000b", { op: "create" }, { create: true });
    const { cursor } = l.changes();
    expect(await l.wait(cursor, 200)).toBe(false);
    const waiter = l.wait(cursor, 10_000);
    const t0 = Date.now();
    const other = await drive(r, ["append", "20261208-0000000b", JSON.stringify({ op: "comment", body: "ping" })]);
    expect(other.code).toBe(0);
    expect(await waiter).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});
