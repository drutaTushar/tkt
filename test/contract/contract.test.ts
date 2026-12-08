import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { DRIVER } from "../ledger/helpers";
import { cleanup, commitAll, git, gitTry, newTicket, ok, project, spawn, tempDir, tkt, worktree } from "../tkt/harness";

afterAll(cleanup);

// Conformance tests for docs/factory-contract.md: the protocols of §7 and the
// guarantees of §8, through the tkt command line only, as separate processes
// in real worktrees and clones. Run against a compiled binary with
//   TKT_BIN=$PWD/bin/tkt bun test test/contract

const claimers = (n: number) => Array.from({ length: n }, (_, i) => `agent-${i + 1}`);

describe("contract §5: interface", () => {
  test("version reports contract 1", async () => {
    expect((await ok(project(), ["version"])).contract).toBe(1);
  });

  test("shapes: ticket, list item, write result, log entry, error with changes", async () => {
    const r = project();
    const id = await newTicket(r, ["--labels", "mobile"], { actor: "alice" });
    const w = await ok(r, ["claim", id], { actor: "agent-1" });
    expect(Object.keys(w).sort()).toEqual(["changed", "event", "id", "path", "rev"]);
    expect(w.path).toBe(join(r, ".tickets", w.path.split("/.tickets/")[1]));
    expect(readFileSync(w.path, "utf8")).toContain("op: claim");

    const t = await ok(r, ["show", id]);
    for (const k of ["id", "rev", "scope", "fields", "sets", "reporter", "created_at", "updated_at", "written_by", "conflicts", "comments", "warnings"]) expect(t).toHaveProperty(k);
    expect(t.written_by.assignee).toEqual({ event: w.event, actor: "agent-1", at: expect.stringMatching(/Z$/), branches: ["main"], here: true });
    expect(t.rev).toBe(w.rev);

    const [item] = await ok(r, ["list"]);
    for (const k of ["id", "rev", "fields", "sets", "conflicts", "unmerged", "updated_at"]) expect(item).toHaveProperty(k);

    const [first] = await ok(r, ["log", id]);
    for (const k of ["event", "at", "actor", "op", "parents", "set", "add", "remove", "body", "branches", "here"]) expect(first).toHaveProperty(k);

    const stale = await tkt(r, ["update", id, "--status", "review", "--if-rev", String(t.rev - 1), "--json"]);
    expect(stale.code).toBe(3);
    expect(stale.out).toBe("");
    expect(stale.errJson).toEqual({
      error: expect.stringContaining("you expected rev"), code: 3,
      changes: [{ rev: t.rev, actor: "agent-1", op: "claim", summary: 'assignee="agent-1" status="in-progress"' }],
    });
  });

  test("exit 5: the write lock not acquired in time; nothing written", async () => {
    const r = project();
    const id = await newTicket(r);
    const holder = Bun.spawn([process.execPath, DRIVER, "hold-lock", "2500"], { cwd: r, stdout: "pipe", stderr: "pipe" });
    const reader = holder.stdout.getReader();
    for (let got = ""; !got.includes("locked");) got += new TextDecoder().decode((await reader.read()).value);
    const busy = await tkt(r, ["comment", id, "x", "--json"], { env: { TKT_BUSY_TIMEOUT_MS: "300" } });
    expect(busy.code).toBe(5);
    expect(busy.errJson.code).toBe(5);
    await holder.exited;
    expect((await ok(r, ["show", id])).comments).toEqual([]);
  }, 20_000);
});

describe("contract §7: protocols", () => {
  test("P1 + T1: of 10 agents racing to claim from their own worktrees, exactly one wins", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const agents = claimers(10).map((a) => ({ a, wt: worktree(r, a) }));
    const runs = await Promise.all(agents.map(({ a, wt }) => tkt(wt, ["claim", id, "--json"], { actor: a })));
    const winners = runs.filter((x) => x.code === 0);
    expect(winners.length).toBe(1);
    expect(runs.filter((x) => x.code === 3).length).toBe(9);
    const t = await ok(r, ["show", id]);
    expect(t.fields.assignee).toBe(agents[runs.indexOf(winners[0]!)]!.a);
    expect((await ok(r, ["log", id])).filter((e: any) => e.op === "claim").length).toBe(1);
    expect(await ok(r, ["list", "--ready"])).toEqual([]);
  }, 60_000);

  test("claim is idempotent for the holder: a retry after an unknown outcome is safe", async () => {
    const r = project();
    const id = await newTicket(r);
    const a = await ok(r, ["claim", id], { actor: "agent-1" });
    const b = await ok(r, ["claim", id], { actor: "agent-1" });
    expect(b).toEqual({ id, rev: a.rev, event: null, path: null, changed: false });
  });

  test("P2: owner updates are conditional on still owning the ticket; comments never conflict", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["claim", id], { actor: "agent-1" });
    await ok(wt, ["comment", id, "--stdin"], { actor: "agent-1", stdin: "progress\nmore" });
    await ok(wt, ["update", id, "--status", "review", "--if", "assignee=agent-1"], { actor: "agent-1" });
    const t = await ok(r, ["show", id]);
    await ok(r, ["claim", id, "--from", "agent-1", "--if-rev", String(t.rev)], { actor: "agent-2" }); // P5 takeover
    await ok(wt, ["comment", id, "still here"], { actor: "agent-1" });
    const late = await tkt(wt, ["update", id, "--status", "closed", "--if", "assignee=agent-1", "--json"], { actor: "agent-1" });
    expect(late.code).toBe(3);
    expect(late.errJson.error).toContain('assignee is "agent-2"');
  });

  test("P3 + T6: a committed claim survives worktree removal and blocks other claims until merge", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["claim", id], { actor: "agent-1" });
    commitAll(wt, "claim");
    git(r, "worktree", "remove", wt);
    const t = await ok(r, ["show", id]);
    expect(t.fields.assignee).toBe("agent-1");
    expect(t.written_by.assignee.branches).toEqual(["agent-1"]);
    expect(t.written_by.assignee.here).toBe(false);
    expect((await tkt(r, ["claim", id, "--json"], { actor: "agent-2" })).code).toBe(3);
    git(r, "merge", "-q", "--no-edit", "agent-1");
    expect((await ok(r, ["show", id, "--branch"])).fields.assignee).toBe("agent-1");
    expect((await ok(r, ["show", id])).written_by.assignee.here).toBe(true);
  });

  test("P4: closed in the PR: the live view shows it closed but not here until merged; a revert reopens it", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["claim", id], { actor: "agent-1" });
    await ok(wt, ["update", id, "--status", "closed", "--if", "assignee=agent-1"], { actor: "agent-1" });
    commitAll(wt, "fix + close");
    const live = await ok(r, ["show", id]);
    expect(live.fields.status).toBe("closed");
    expect(live.written_by.status).toMatchObject({ here: false, branches: ["agent-1"] });
    expect((await ok(r, ["show", id, "--branch"])).fields.status).toBe("open");
    expect((await ok(r, ["list", "--unmerged"])).map((x: any) => x.id)).toEqual([id]);
    git(r, "merge", "-q", "--no-ff", "--no-edit", "agent-1");
    expect((await ok(r, ["show", id, "--branch"])).fields.status).toBe("closed");
    git(r, "revert", "--no-edit", "-m", "1", "HEAD");
    git(r, "worktree", "remove", wt);
    git(r, "branch", "-q", "-D", "agent-1"); // P4: delete the branch after merging
    expect((await ok(r, ["show", id])).fields.status).toBe("open");
  });

  test("P5: takeover needs the holder and the rev read; stale reads are refused", async () => {
    const r = project();
    const id = await newTicket(r);
    await ok(r, ["claim", id], { actor: "agent-1" });
    const { rev } = await ok(r, ["show", id]);
    await ok(r, ["comment", id, "I am alive"], { actor: "agent-1" });
    const stale = await tkt(r, ["claim", id, "--from", "agent-1", "--if-rev", String(rev), "--json"], { actor: "agent-2" });
    expect(stale.code).toBe(3);
    expect(stale.errJson.changes.map((c: any) => c.op)).toEqual(["comment"]);
    const fresh = await ok(r, ["show", id]);
    expect((await tkt(r, ["claim", id, "--from", "agent-9", "--json"], { actor: "agent-2" })).code).toBe(3);
    await ok(r, ["claim", id, "--from", "agent-1", "--if-rev", String(fresh.rev)], { actor: "agent-2" });
    expect((await ok(r, ["show", id])).fields).toMatchObject({ assignee: "agent-2", status: "in-progress" });
  });

  test("P6: deleting an abandoned branch drops its claim from the live view, with remove rows in the feed", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["claim", id], { actor: "agent-1" });
    commitAll(wt, "claim");
    git(r, "worktree", "remove", wt);
    const { cursor } = await ok(r, ["changes"]);
    git(r, "branch", "-q", "-D", "agent-1");
    const t = await ok(r, ["show", id]);
    expect(t.fields).toMatchObject({ assignee: "", status: "open" });
    expect((await ok(r, ["list", "--ready"])).map((x: any) => x.id)).toEqual([id]);
    expect((await ok(r, ["changes", "--since", cursor])).rows.map((x: any) => [x.kind, x.op])).toEqual([["remove", "claim"]]);
    // A claim that already reached main is released from the control checkout.
    await ok(r, ["claim", id], { actor: "agent-3" });
    await ok(r, ["release", id, "--from", "agent-3"], { actor: "factory" });
    expect((await ok(r, ["show", id])).fields).toMatchObject({ assignee: "", status: "open" });
  });

  test("P7: watch loop: --wait wakes on a write from another worktree; an old epoch gives exit 4", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    const { cursor } = await ok(r, ["changes"]);
    const waiting = tkt(r, ["changes", "--since", cursor, "--wait", "20", "--json"]);
    await Bun.sleep(300);
    await ok(wt, ["comment", id, "hello"], { actor: "agent-1" });
    const got = await waiting;
    expect(got.code).toBe(0);
    expect(got.json.rows.map((x: any) => [x.ticket, x.op, x.branch])).toEqual([[id, "comment", "agent-1"]]);
    await ok(r, ["sync", "--rebuild"]);
    const reset = await tkt(r, ["changes", "--since", got.json.cursor, "--wait", "5", "--json"]);
    expect(reset.code).toBe(4);
    expect((await tkt(r, ["changes", "--since", reset.json.cursor, "--json"])).code).toBe(0);
  }, 30_000);

  test("P8 + T8: two machines both claim; after fetch the conflict is flagged, refuses conditions, and a control write resolves it", async () => {
    const seed = project();
    const id = await newTicket(seed);
    commitAll(seed, "ticket");
    const origin = join(tempDir("tkt-origin-"), "o.git");
    git(seed, "clone", "-q", "--bare", seed, origin);
    const m1 = join(tempDir("tkt-m1-"), "r"), m2 = join(tempDir("tkt-m2-"), "r");
    git(seed, "clone", "-q", origin, m1);
    git(seed, "clone", "-q", origin, m2);

    await ok(m1, ["claim", id], { actor: "agent-1" });
    await ok(m2, ["claim", id], { actor: "agent-2" }); // no lock across machines: both succeed
    await ok(m1, ["comment", id, "from m1"], { actor: "agent-1" });
    await ok(m2, ["comment", id, "from m2"], { actor: "agent-2" });
    commitAll(m1, "claim");
    git(m1, "push", "-q", "origin", "main");
    git(m2, "fetch", "-q");

    const t = await ok(m2, ["show", id]);
    expect(Object.keys(t.conflicts)).toEqual(["assignee"]);
    expect(t.conflicts.assignee.map((a: any) => a.value).sort()).toEqual(["agent-1", "agent-2"]);
    expect(t.comments.map((c: any) => c.body).sort()).toEqual(["from m1", "from m2"]);
    expect((await ok(m2, ["list", "--conflicted"])).map((x: any) => x.id)).toEqual([id]);
    expect((await ok(m2, ["list", "--ready"]))).toEqual([]);
    const cond = await tkt(m2, ["update", id, "--status", "review", "--if", "assignee=agent-2", "--json"], { actor: "agent-2" });
    expect(cond.code).toBe(3);
    expect(cond.errJson.error).toContain("conflicted");

    await ok(m2, ["update", id, "--assignee", "agent-2"], { actor: "factory" }); // control write
    expect((await ok(m2, ["show", id])).conflicts).toEqual({});
    commitAll(m2, "resolve");
    git(m2, "pull", "-q", "--no-rebase", "--no-edit");
    const merged = await ok(m2, ["show", id, "--branch"]);
    expect(merged.conflicts).toEqual({});
    expect(merged.fields.assignee).toBe("agent-2");
  }, 30_000);
});

describe("contract §8: guarantees", () => {
  test("T2: 30 concurrent writers in 3 worktrees lose nothing", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wts = [r, worktree(r, "w1"), worktree(r, "w2")];
    const runs = await Promise.all(Array.from({ length: 30 }, (_, i) => tkt(wts[i % 3]!, ["comment", id, `c${i}`], { actor: `agent-${i % 3}` })));
    expect(runs.map((x) => x.code)).toEqual(Array(30).fill(0));
    const t = await ok(r, ["show", id]);
    expect(t.comments.map((c: any) => c.body).sort()).toEqual(Array.from({ length: 30 }, (_, i) => `c${i}`).sort());
    const log = await ok(r, ["log", id]);
    expect(new Set(log.flatMap((e: any) => e.parents)).size).toBe(30); // a chain: each write built on the previous
  }, 60_000);

  test("T3: readers never see a partial ticket while writers run", async () => {
    const r = project();
    const id = await newTicket(r);
    const writers = Array.from({ length: 10 }, (_, i) => tkt(r, ["update", id, "--title", `title ${i} `.repeat(200).trim()], { actor: `w${i}` }));
    const reads: Promise<any>[] = [];
    for (let i = 0; i < 10; i++) reads.push(tkt(r, ["show", id, "--json"]));
    const [ws, rs] = await Promise.all([Promise.all(writers), Promise.all(reads)]);
    expect(ws.every((x) => x.code === 0)).toBe(true);
    for (const x of rs) {
      expect(x.code).toBe(0);
      expect(x.json.fields.title === "T" || /^(title \d+ ?)+$/.test(x.json.fields.title)).toBe(true);
    }
  }, 60_000);

  test("T7 + T11: branches changing the same ticket merge without conflicts; history is only file additions", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const a = worktree(r, "a"), b = worktree(r, "b");
    await ok(a, ["update", id, "--priority", "P0", "--labels", "mobile"], { actor: "agent-a" });
    await ok(b, ["update", id, "--severity", "Blocker", "--labels", "regression"], { actor: "agent-b" });
    await ok(a, ["comment", id, "a"], { actor: "agent-a" });
    await ok(b, ["comment", id, "b"], { actor: "agent-b" });
    commitAll(a, "a");
    commitAll(b, "b");
    git(r, "merge", "-q", "--no-edit", "a");
    expect(gitTry(r, "merge", "--no-edit", "b").code).toBe(0);
    git(r, "worktree", "remove", a);
    git(r, "worktree", "remove", b);
    const t = await ok(r, ["show", id, "--branch"]);
    expect(t.fields).toMatchObject({ priority: "P0", severity: "Blocker" });
    // b's "--labels regression" saw a's label in the live view (same machine) and removed it.
    // Labels added concurrently on different machines are all kept (P8 + T8).
    expect(t.sets.labels).toEqual(["regression"]);
    expect(t.comments.length).toBe(2);
    const statuses = git(r, "log", "--format=", "--name-status", "--", ".tickets").split("\n").filter((l) => l.includes(`${id}/`));
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((l) => l.startsWith("A\t"))).toBe(true);
  });

  test("T9: the live view predicts the merge", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const a = worktree(r, "a");
    await ok(a, ["claim", id], { actor: "agent-a" });
    await ok(a, ["update", id, "--status", "review"], { actor: "agent-a" });
    commitAll(a, "a");
    const predicted = await ok(r, ["show", id]);
    git(r, "merge", "-q", "--no-edit", "a");
    const merged = await ok(r, ["show", id, "--branch"]);
    expect(merged.fields).toEqual(predicted.fields);
    const after = await ok(r, ["show", id]);
    expect(after.rev).toBe(predicted.rev); // merging changed nothing live
  });

  test("a killed writer leaves the ticket readable and writable (T5, process level)", async () => {
    const r = project();
    const id = await newTicket(r);
    const p = spawn(r, ["comment", id, "x".repeat(100_000)]);
    await Bun.sleep(30);
    p.kill(9);
    await p.exited;
    expect((await tkt(r, ["show", id, "--json"])).code).toBe(0);
    await ok(r, ["comment", id, "after"]);
    expect((await ok(r, ["show", id])).comments.at(-1).body).toBe("after");
  });
});
