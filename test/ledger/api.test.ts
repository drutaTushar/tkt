import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { LIVE_SCHEMA, Ledger, LedgerBusy, LedgerConflict, LedgerError } from "../../src/ledger/ledger";
import { DRIVER, cleanup, commitAll, git, newRepo, tempDir } from "./helpers";

afterAll(cleanup);

// Ledger features added for tkt v2 (docs/tkt-v2-spec.md §9).

const S = "20261208-0000a11e";
const open = (top: string, extra: Partial<Parameters<typeof Ledger.open>[0]> = {}) =>
  Ledger.open({ dir: join(top, ".tickets"), actor: "tester", ...extra });

describe("ledger additions for tkt v2", () => {
  test("a condition can accept one of several values; the refusal names them all", () => {
    const l = open(newRepo());
    l.append(S, { op: "create", set: { status: "review", assignee: "" } }, { create: true });
    l.append(S, { op: "claim", set: { assignee: "a" } }, { ifFields: { status: ["open", "review"], assignee: "" } });
    l.append(S, { op: "update", set: { status: "closed" } });
    expect(() => l.append(S, { op: "claim", set: { assignee: "b" } }, { ifFields: { status: ["open", "review"] } }))
      .toThrow('status is "closed", you expected one of "open", "review"');
  });

  test("a stale-rev conflict carries what changed since, as data", () => {
    const r = newRepo();
    const l = open(r);
    const { rev } = l.append(S, { op: "create", set: { status: "open" } }, { create: true });
    open(r, { actor: "other" }).append(S, { op: "claim", set: { assignee: "other" } });
    let err: any;
    try { l.append(S, { op: "update", set: { status: "x" } }, { ifRev: rev }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(LedgerConflict);
    expect(err.changes).toEqual([{ rev: expect.any(Number), actor: "other", op: "claim", summary: 'other claim assignee="other"' }]);
    expect(err.changes[0].rev).toBeGreaterThan(rev);
  });

  test("a live store from a newer tkt is refused and left untouched, never rebuilt", () => {
    const r = newRepo();
    const l = open(r);
    l.append(S, { op: "create" }, { create: true });
    const path = l.livePath;
    l.close();
    const db = new Database(path);
    db.exec(`PRAGMA user_version = ${LIVE_SCHEMA + 1}`);
    db.close();
    expect(() => open(r)).toThrow(/created by a newer tkt/);
    const after = new Database(path);
    expect((after.query("PRAGMA user_version").get() as any).user_version).toBe(LIVE_SCHEMA + 1);
    expect((after.query("SELECT COUNT(*) AS n FROM events").get() as any).n).toBe(1);
    after.close();
  });

  test("a writer that cannot get the lock in time fails with LedgerBusy (code 5) and writes nothing", async () => {
    const r = newRepo();
    const l = open(r, { busyTimeoutMs: 200 });
    l.append(S, { op: "create" }, { create: true });
    commitAll(r, "create");
    const wt = join(tempDir(), "wt");
    git(r, "worktree", "add", "-q", "-b", "other", wt);
    const holder = Bun.spawn([process.execPath, DRIVER, "hold-lock", "1500"], { cwd: wt, stdout: "pipe", stderr: "pipe" });
    const reader = holder.stdout.getReader();
    for (let got = ""; !got.includes("locked");) got += new TextDecoder().decode((await reader.read()).value);

    let err: any;
    const t0 = Date.now();
    try { l.append(S, { op: "comment", body: "too late" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(LedgerBusy);
    expect(err).toBeInstanceOf(LedgerError);
    expect(err.code).toBe(5);
    expect(Date.now() - t0).toBeLessThan(1200);
    await holder.exited;
    expect(l.read(S)!.count).toBe(1); // nothing was written
    expect(l.append(S, { op: "comment", body: "now" }).state.count).toBe(2);
  }, 20_000);

  test("onChange reports the streams that changed: own writes, changes found by a scan, rebuilds", () => {
    const r = newRepo();
    const seen: string[][] = [];
    const l = open(r, { onChange: (s) => seen.push(s) });
    const T = "20261208-0000a11f";
    l.append(S, { op: "create" }, { create: true });
    expect(seen).toEqual([[S]]);

    // A change arriving outside tkt (as with git pull): an event file copied in from another repository.
    const elsewhere = open(newRepo(), { actor: "other" });
    const made = elsewhere.append(T, { op: "create" }, { create: true });
    mkdirSync(dirname(l.pathOf(T, made.id)), { recursive: true });
    copyFileSync(made.path, l.pathOf(T, made.id));
    l.refresh();
    expect(seen.at(-1)).toEqual([T]);
    const n = seen.length;
    l.refresh(); // nothing new
    expect(seen.length).toBe(n);

    l.rebuild();
    expect(seen.at(-1)).toEqual([S, T]);

    let failed = false;
    try { l.append(S, { op: "x" }, { ifRev: 1 }); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(seen.at(-1)).toEqual([S, T]); // a refused write reports nothing
  });

  test("unmergedStreams: streams with live events that are not in this checkout", () => {
    const r = newRepo();
    const l = open(r);
    l.append(S, { op: "create" }, { create: true });
    commitAll(r, "create");
    const wt = join(tempDir(), "wt");
    git(r, "worktree", "add", "-q", "-b", "agent", wt);
    expect([...l.unmergedStreams()]).toEqual([]);
    open(wt, { actor: "agent" }).append(S, { op: "update", set: { status: "review" } });
    expect([...l.unmergedStreams()]).toEqual([S]);
    expect([...open(wt).unmergedStreams()]).toEqual([]);
  });
});
