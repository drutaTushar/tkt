import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { Ledger } from "../../src/ledger/ledger";
import { cleanup, commitAll, drive, git, newRepo, tempDir, type Run } from "./helpers";

afterAll(cleanup);

// Every operation here runs in its own OS process, as concurrent agents would.

const open = (top: string, actor = "tester") => Ledger.open({ dir: join(top, ".tickets"), actor });
const J = JSON.stringify;

function repoWithWorktrees(n: number) {
  const main = newRepo();
  const s = "20261208-0000c0de";
  const l = open(main, "human");
  l.append(s, { op: "create", set: { title: "race me", status: "open", assignee: "" } }, { create: true });
  l.close();
  commitAll(main, "create");
  const wts = [main];
  for (let i = 0; i < n; i++) {
    const p = join(tempDir(), `wt${i}`);
    git(main, "worktree", "add", "-q", "-b", `agent${i}`, p);
    wts.push(p);
  }
  return { main, wts, s };
}

describe("concurrency across processes and worktrees", () => {
  test("claim race: 12 agents in 4 worktrees, exactly one wins, the rest get exit 3", async () => {
    const { wts, s } = repoWithWorktrees(3);
    const runs = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      drive(wts[i % 4]!, ["append", s, J({ op: "claim", set: { status: "in-progress", assignee: `agent${i}` } }),
        J({ ifFields: { status: "open", assignee: "" } })], { TKT_ACTOR: `agent${i}` })));
    const won = runs.filter((r) => r.code === 0);
    expect(won.length).toBe(1);
    expect(runs.filter((r) => r.code === 3).length).toBe(11);
    expect(runs.find((r) => r.code === 3)!.err).toContain('assignee is "agent');
    const v = open(wts[0]!).read(s)!;
    expect(v.fields.assignee!.value).toMatch(/^agent\d+$/);
    expect(v.count).toBe(2);
  }, 30_000);

  test("30 concurrent writers in 3 worktrees: nothing lost, one causal chain, no conflicts on any branch", async () => {
    const { wts, s } = repoWithWorktrees(3);
    const writers = wts.slice(1);
    const runs = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      drive(writers[i % 3]!, ["append", s, J({ op: "update", set: { status: `s${i}` }, add: { labels: [`l${i}`] } })],
        { TKT_ACTOR: `w${i}` })));
    expect(runs.map((r) => r.code)).toEqual(Array(30).fill(0));
    const revs = runs.map((r) => r.json.rev);
    expect(new Set(revs).size).toBe(30);

    const l = open(wts[0]!);
    const live = l.read(s)!;
    expect(live.count).toBe(31);
    expect(live.heads.length).toBe(1);          // every write saw every earlier one
    expect(live.conflicts).toEqual([]);
    expect(live.sets.labels!.length).toBe(30);
    expect(live.rev).toBe(Math.max(...revs));
    for (const w of writers) {
      const b = Ledger.open({ dir: join(w, ".tickets") }).read(s, { scope: "branch" })!;
      expect(b.count).toBe(11);
      expect(b.heads.length).toBe(1);
      expect(b.conflicts).toEqual([]);
    }
    // and after merging all branches, main agrees with the live view
    for (let i = 0; i < 3; i++) commitAll(writers[i]!, `w${i}`);
    for (let i = 0; i < 3; i++) git(wts[0]!, "merge", "-q", "--no-edit", `agent${i}`);
    const merged = l.read(s, { scope: "branch" })!;
    expect(merged.fields).toEqual(live.fields);
    expect(merged.heads).toEqual(live.heads);
  }, 30_000);

  test("40 concurrent creates of new streams from 4 worktrees", async () => {
    const { wts } = repoWithWorktrees(3);
    const runs = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      drive(wts[i % 4]!, ["append", `20261208-1000${String(i).padStart(4, "0")}`, J({ op: "create", set: { n: String(i) } }), J({ create: true })])));
    expect(runs.filter((r) => r.code !== 0).map((r) => r.err)).toEqual([]);
    expect(open(wts[0]!).list().length).toBe(41);
  }, 30_000);

  test("cold start: 20 processes open a never-used repository at once", async () => {
    const r = newRepo();
    const runs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      drive(r, ["append", `20261208-2000${String(i).padStart(4, "0")}`, J({ op: "create" }), J({ create: true })])));
    expect(runs.filter((x) => x.code !== 0).map((x) => x.err)).toEqual([]);
    expect(open(r).list().length).toBe(20);
  }, 30_000);

  test("no torn reads: an agent reading the raw files during 20 concurrent writes never sees a partial file", async () => {
    const { wts, s } = repoWithWorktrees(1);
    const w = wts[1]!;
    const dir = dirname(open(w).pathOf(s, "x"));
    const reader = drive(w, ["raw-scan", dir, s, "2500"]);
    await Bun.sleep(100);
    const writers = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      drive(w, ["append", s, J({ op: "comment", body: `comment ${i}\n`.repeat(200) })])));
    expect(writers.every((x) => x.code === 0)).toBe(true);
    const r = await reader;
    expect(r.json.bad).toBe(0);
    expect(r.json.files).toBeGreaterThan(0);
  }, 30_000);
});

describe("one write lock per repository", () => {
  async function holdLock(cwd: string, ms: number, die = false) {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "driver.ts"), "hold-lock", String(ms), ...(die ? ["die"] : [])],
      { cwd, stdout: "pipe", stderr: "pipe" });
    const reader = p.stdout.getReader();
    let got = "";
    while (!got.includes("locked")) { const { value, done } = await reader.read(); if (done) break; got += new TextDecoder().decode(value); }
    return p;
  }

  test("a lock taken in one worktree blocks writers in another; readers are not blocked", async () => {
    const { wts, s } = repoWithWorktrees(1);
    open(wts[0]!).read(s); // settle the index
    const holder = await holdLock(wts[1]!, 1500);
    const t0 = Date.now();
    const read = await drive(wts[0]!, ["read", s]);
    const readMs = Date.now() - t0;
    const write = await drive(wts[0]!, ["append", s, J({ op: "comment", body: "after the lock" })]);
    const writeMs = Date.now() - t0;
    await holder.exited;
    expect(read.code).toBe(0);
    expect(readMs).toBeLessThan(1000);
    expect(write.code).toBe(0);
    expect(writeMs).toBeGreaterThanOrEqual(1200);
  }, 30_000);

  test("a writer killed while holding the lock releases it (kill -9)", async () => {
    const { wts, s } = repoWithWorktrees(1);
    const holder = await holdLock(wts[1]!, 300, true); // SIGKILLs itself after 300 ms, mid-transaction
    const t0 = Date.now();
    const write = await drive(wts[0]!, ["append", s, J({ op: "comment", body: "x" })]);
    expect(write.code).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200); // it did wait for the dead holder…
    expect(Date.now() - t0).toBeLessThan(5_000);         // …but not for the 15 s busy timeout
    expect(await holder.exited).not.toBe(0);
  }, 30_000);
});

describe("crash safety", () => {
  test("killed after writing the file but before indexing: the event is kept (rolled forward)", async () => {
    const { wts, s } = repoWithWorktrees(1);
    const crash = await drive(wts[1]!, ["crash-append", s, J({ op: "comment", body: "survives" })]);
    expect(crash.code).not.toBe(0);
    const v = open(wts[0]!).read(s)!;
    expect(v.count).toBe(2);
    expect(v.events.some((e) => e.body === "survives")).toBe(true);
    const files = readdirSync(dirname(open(wts[1]!).pathOf(s, "x")));
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  }, 30_000);

  test("killed in the middle of a batch: the written files are rolled back on the next open", async () => {
    const { wts, s } = repoWithWorktrees(1);
    const others = ["20261208-0000d001", "20261208-0000d002"];
    const items = [
      { stream: s, draft: { op: "link", add: { relates: others } } },
      ...others.map((o) => ({ stream: o, draft: { op: "create", add: { relates: [s] } }, cond: { create: true } })),
    ];
    const crash = await drive(wts[1]!, ["crash-batch", J(items), "2"]);
    expect(crash.code).not.toBe(0);
    const lw = open(wts[1]!);
    const tktDir = join(lw.repo!.commonDir, "tkt");
    expect(readdirSync(tktDir).some((f) => f.startsWith("pending-"))).toBe(true); // journal left behind
    expect(existsSync(dirname(lw.pathOf(others[0]!, "x")))).toBe(true);           // and a half-written batch

    const after = open(wts[0]!).read(s)!;            // any later tkt process recovers
    expect(after.count).toBe(1);
    expect(open(wts[0]!).read(others[0]!)).toBeNull();
    expect(readdirSync(tktDir).some((f) => f.startsWith("pending-"))).toBe(false);
    expect(readdirSync(dirname(lw.pathOf(s, "x"))).filter((f) => f.endsWith(".md")).length).toBe(1);
    // and the same batch then succeeds
    const ok = await drive(wts[1]!, ["batch", J(items)]);
    expect(ok.code).toBe(0);
    expect(open(wts[0]!).read(others[1]!)!.sets.relates).toEqual([s]);
  }, 30_000);
});
