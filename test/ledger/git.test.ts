import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { Ledger } from "../../src/ledger/ledger";
import { cleanup, commitAll, git, gitTry, newRepo, tempDir } from "./helpers";

afterAll(cleanup);

const open = (top: string, actor = "tester") => Ledger.open({ dir: join(top, ".tickets"), actor });
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : []);
const put = (top: string, rel: string, content: string) => {
  mkdirSync(join(top, rel, ".."), { recursive: true });
  writeFileSync(join(top, rel), content);
};

// ── 1. Plain git: is "one immutable file per event" merge-safe? ──────────

describe("git mechanics the design relies on", () => {
  const S = ".tickets/7/20261208-4f2a91c3";

  /** main has e0; branch a adds ea (+code), branch b adds eb (+code). */
  function forked(): string {
    const r = newRepo();
    put(r, `${S}/e0.md`, "---\nop: create\n---\n");
    commitAll(r, "base");
    git(r, "checkout", "-q", "-b", "a");
    put(r, `${S}/ea.md`, "---\nop: update\n---\nfrom a\n");
    put(r, "src/a.ts", "a\n");
    commitAll(r, "a");
    git(r, "checkout", "-q", "-b", "b", "main");
    put(r, `${S}/eb.md`, "---\nop: update\n---\nfrom b\n");
    put(r, "src/b.ts", "b\n");
    commitAll(r, "b");
    return r;
  }

  const methods: [string, (r: string) => void][] = [
    ["merge (ort)", (r) => git(r, "merge", "-q", "-s", "ort", "--no-edit", "a")],
    ["merge (recursive)", (r) => git(r, "merge", "-q", "-s", "recursive", "--no-edit", "a")],
    ["rebase", (r) => git(r, "rebase", "-q", "a")],
    ["cherry-pick", (r) => git(r, "cherry-pick", "a")],
    ["squash merge", (r) => { git(r, "merge", "-q", "--squash", "a"); git(r, "commit", "-q", "-m", "squash"); }],
  ];
  for (const [name, run] of methods) {
    test(`different new files in one directory: ${name} is clean and keeps every event`, () => {
      const r = forked(); // on branch b
      run(r);
      expect(gitTry(r, "diff", "--name-only", "--diff-filter=U").out.trim()).toBe("");
      expect(files(join(r, S))).toEqual(["e0.md", "ea.md", "eb.md"]);
    });
  }

  test("with a real code conflict, only the code file conflicts — never the ticket files", () => {
    const r = newRepo();
    put(r, "src/x.ts", "base\n");
    commitAll(r, "base");
    git(r, "checkout", "-q", "-b", "a");
    put(r, "src/x.ts", "from a\n");
    put(r, `${S}/ea.md`, "---\nop: update\n---\n");
    commitAll(r, "a");
    git(r, "checkout", "-q", "-b", "b", "main");
    put(r, "src/x.ts", "from b\n");
    put(r, `${S}/eb.md`, "---\nop: update\n---\n");
    commitAll(r, "b");
    expect(gitTry(r, "merge", "--no-edit", "a").code).not.toBe(0);
    expect(git(r, "diff", "--name-only", "--diff-filter=U").trim()).toBe("src/x.ts");
    expect(files(join(r, S))).toEqual(["ea.md", "eb.md"]);
  });

  test("the same event file added on both sides (copied/cherry-picked) merges cleanly", () => {
    const r = newRepo();
    git(r, "checkout", "-q", "-b", "a");
    put(r, `${S}/e1.md`, "same\n");
    commitAll(r, "a");
    git(r, "checkout", "-q", "-b", "b", "main");
    put(r, `${S}/e1.md`, "same\n");
    commitAll(r, "b");
    expect(gitTry(r, "merge", "--no-edit", "a").code).toBe(0);
  });

  test("the same name with different content DOES conflict — why event ids carry 32 random bits", () => {
    const r = newRepo();
    git(r, "checkout", "-q", "-b", "a");
    put(r, `${S}/e1.md`, "one\n");
    commitAll(r, "a");
    git(r, "checkout", "-q", "-b", "b", "main");
    put(r, `${S}/e1.md`, "two\n");
    commitAll(r, "b");
    expect(gitTry(r, "merge", "--no-edit", "a").code).not.toBe(0);
  });

  test("deleting files on one side while the other side adds: deletion and addition both apply (safe for compaction)", () => {
    const r = newRepo();
    put(r, `${S}/e0.md`, "0\n");
    put(r, `${S}/e1.md`, "1\n");
    commitAll(r, "base");
    git(r, "checkout", "-q", "-b", "pack");
    git(r, "rm", "-q", `${S}/e0.md`, `${S}/e1.md`);
    put(r, `${S}/pack-1.md`, "0\n1\n");
    commitAll(r, "pack");
    git(r, "checkout", "-q", "-b", "work", "main");
    put(r, `${S}/e2.md`, "2\n");
    commitAll(r, "work");
    expect(gitTry(r, "merge", "--no-edit", "pack").code).toBe(0);
    expect(files(join(r, S))).toEqual(["e2.md", "pack-1.md"]);
  });
});

// ── 2. The ledger on real branches ───────────────────────────────────────

describe("ledger across branches, merges and machines", () => {
  test("history: every action is a file addition; the commit carries code and ticket change together", () => {
    const r = newRepo();
    const l = open(r, "alice");
    const s = "20261208-0000aaaa";
    l.append(s, { op: "create", set: { title: "Login button dead", status: "open" }, bodyIs: "description", body: "Tap does nothing." }, { create: true });
    commitAll(r, `ticket: add ${s}`);
    l.append(s, { op: "comment", body: "Repro on Safari 17." });
    l.append(s, { op: "update", set: { status: "in-progress", assignee: "alice" } });
    commitAll(r, "ticket: claim");
    put(r, "src/login.ts", "debounce()\n");
    l.append(s, { op: "update", set: { status: "review" }, body: "Fixed by debouncing; see src/login.ts." });
    commitAll(r, "fix: debounce login");

    const statuses = git(r, "log", "--format=", "--name-status", "--", ".tickets").trim().split("\n");
    expect(statuses.length).toBe(4);
    expect(statuses.every((l) => l.startsWith("A\t"))).toBe(true); // never M or D

    const show = git(r, "show", "--name-only", "--format=", "HEAD");
    expect(show).toContain("src/login.ts");
    expect(show).toContain(`.tickets/`);
    const patch = git(r, "show", "--format=", "HEAD", "--", ".tickets");
    expect(patch).toContain("+  status: review");
    expect(patch).toContain("+Fixed by debouncing; see src/login.ts.");

    // `git log` on the stream directory is the ticket's history
    const dir = l.pathOf(s, "x").replace(/\/x\.md$/, "").slice(r.length + 1);
    expect(git(r, "log", "--format=%s", "--", dir).trim().split("\n")).toEqual(["fix: debounce login", "ticket: claim", `ticket: add ${s}`]);
    const v = l.read(s, { scope: "branch" })!;
    expect(v.fields.status!.value).toBe("review");
    expect(v.events.length).toBe(4);
    l.close();
  });

  test("two machines edit the same field: merge is clean, the conflict is flagged, a later write resolves it", () => {
    const origin = tempDir();
    git(origin, "init", "-q", "--bare", "-b", "main");
    const m1 = tempDir(), m2 = tempDir();
    git(m1, "clone", "-q", origin, ".");
    git(m1, "commit", "-q", "--allow-empty", "-m", "init");
    const s = "20261208-0000bbbb";
    const l1 = open(m1, "m1");
    l1.append(s, { op: "create", set: { status: "open", title: "t" } }, { create: true });
    commitAll(m1, "create");
    git(m1, "push", "-q", "origin", "main");
    git(m2, "clone", "-q", origin, ".");
    const l2 = open(m2, "m2");

    // offline, concurrently: different live stores, so neither sees the other
    l1.append(s, { op: "update", set: { status: "resolved" }, add: { labels: ["auth"] } });
    l1.append(s, { op: "comment", body: "fixed on m1" });
    commitAll(m1, "m1 work");
    l2.append(s, { op: "update", set: { status: "wontfix" }, add: { labels: ["ui"] } });
    l2.append(s, { op: "comment", body: "not a bug says m2" });
    commitAll(m2, "m2 work");

    git(m1, "push", "-q", "origin", "main");
    expect(gitTry(m2, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main").code).toBe(0); // clean merge

    const v = l2.read(s, { scope: "branch" })!;
    expect(v.conflicts).toEqual(["status"]);
    expect(v.sets.labels!.sort()).toEqual(["auth", "ui"]);                         // both kept
    expect(v.events.filter((e) => e.op === "comment").map((e) => e.body).sort()).toEqual(["fixed on m1", "not a bug says m2"]);
    expect(v.heads.length).toBe(2);

    // a conditional write on a conflicted field is refused…
    expect(() => l2.append(s, { op: "update", set: { assignee: "x" } }, { ifFields: { status: "wontfix" } })).toThrow(/conflicted/);
    // …and any write of the field after the merge settles it, for everyone who merges it
    l2.append(s, { op: "update", set: { status: "resolved" }, body: "agreed with m1" });
    commitAll(m2, "resolve");
    git(m2, "push", "-q", "origin", "main");
    git(m1, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main");
    for (const l of [l1, l2]) {
      const w = l.read(s, { scope: "branch" })!;
      expect(w.conflicts).toEqual([]);
      expect(w.fields.status!.value).toBe("resolved");
      expect(w.heads.length).toBe(1);
    }
    l1.close(); l2.close();
  });

  test("rebase, squash and cherry-pick move events without changing them", () => {
    const r = newRepo();
    const s = "20261208-0000cccc";
    const l = open(r, "dev");
    l.append(s, { op: "create", set: { status: "open" } }, { create: true });
    commitAll(r, "create");
    git(r, "checkout", "-q", "-b", "feat");
    l.append(s, { op: "update", set: { status: "in-progress" } });
    commitAll(r, "feat 1");
    l.append(s, { op: "comment", body: "wip" });
    commitAll(r, "feat 2");
    const before = l.read(s, { scope: "branch" })!;

    git(r, "checkout", "-q", "main");
    put(r, "src/other.ts", "x\n");
    commitAll(r, "main moves on");

    git(r, "checkout", "-q", "feat");
    git(r, "rebase", "-q", "main");
    const rebased = l.read(s, { scope: "branch" })!;
    expect(rebased.fields).toEqual(before.fields);
    expect(rebased.heads).toEqual(before.heads);

    git(r, "checkout", "-q", "main");
    git(r, "merge", "-q", "--squash", "feat");
    git(r, "commit", "-q", "-m", "squashed");
    expect(l.read(s, { scope: "branch" })!.heads).toEqual(before.heads);

    // cherry-pick one commit to a release branch, then merge feat there too: identical adds dedupe
    git(r, "checkout", "-q", "-b", "release", "HEAD~1");
    git(r, "cherry-pick", "feat~1");
    expect(l.read(s, { scope: "branch" })!.fields.status!.value).toBe("in-progress");
    expect(gitTry(r, "merge", "--no-edit", "feat").code).toBe(0);
    expect(l.read(s, { scope: "branch" })!.heads).toEqual(before.heads);
    l.close();
  });

  test("git revert of a commit removes its events: the ticket change is undone with the code", () => {
    const r = newRepo();
    const s = "20261208-0000dddd";
    const l = open(r, "dev");
    l.append(s, { op: "create", set: { status: "open" } }, { create: true });
    commitAll(r, "create");
    put(r, "src/fix.ts", "fix\n");
    l.append(s, { op: "update", set: { status: "resolved" } });
    commitAll(r, "fix");
    expect(l.read(s)!.fields.status!.value).toBe("resolved");
    git(r, "revert", "--no-edit", "HEAD");
    expect(l.read(s)!.fields.status!.value).toBe("open");
    expect(l.read(s, { scope: "branch" })!.fields.status!.value).toBe("open");
    l.close();
  });
});
