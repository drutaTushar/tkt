import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, commitAll, git, gitTry, newTicket, ok, project, tempDir, tkt, worktree } from "./harness";

afterAll(cleanup);

// The rendered view, .tickets/.view/<id>.md (docs/tkt-v2-spec.md §5), and
// the git hooks that keep it fresh.

const viewOf = (top: string, id: string) => join(top, ".tickets", ".view", `${id}.md`);
const read = (top: string, id: string) => readFileSync(viewOf(top, id), "utf8");
const revIn = (text: string) => Number(/^rev: (\d+)$/m.exec(text)![1]);

describe("rendered view", () => {
  test("a write renders the ticket into every worktree, with its rev and that checkout's unmerged changes", async () => {
    const r = project();
    const id = await newTicket(r, ["--labels", "mobile", "--description", "line1\nline2"]);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["claim", id], { actor: "agent-1" });
    const { rev } = await ok(r, ["show", id]);
    for (const top of [r, wt]) {
      const text = read(top, id);
      expect(revIn(text)).toBe(rev);
      expect(text).toContain(`Act with: tkt update ${id} --if-rev ${rev}`);
      expect(text).toContain("| assignee | agent-1 |");
      expect(text).toContain("line1\nline2");
    }
    expect(read(r, id)).toContain('## Not merged into this checkout yet\n\n- assignee = "agent-1" (agent-1, on agent-1)');
    expect(read(wt, id)).not.toContain("Not merged");
    expect(gitTry(r, "status", "--porcelain").out).toBe(""); // never committed
  });

  test("a ticket that leaves the live view loses its file", async () => {
    const r = project();
    const wt = worktree(r, "scratch");
    const id = await newTicket(wt);
    commitAll(wt, "ticket on a branch");
    expect(existsSync(viewOf(r, id))).toBe(true);
    git(r, "worktree", "remove", wt);
    git(r, "branch", "-q", "-D", "scratch");
    await ok(r, ["list"]); // any command notices
    expect(existsSync(viewOf(r, id))).toBe(false);
  });

  test("sync renders everything into this worktree and removes stale files", async () => {
    const r = project();
    const a = await newTicket(r);
    const b = await newTicket(r);
    const dir = join(r, ".tickets", ".view");
    writeFileSync(join(dir, "20200101-deadbeef.md"), "stale");
    writeFileSync(viewOf(r, a), "damaged");
    const s = await ok(r, ["sync"]);
    expect(s.view).toEqual({ written: 1, removed: 1 });
    expect(readdirSync(dir).sort()).toEqual([`${a}.md`, `${b}.md`].sort());
    expect(read(r, a)).toContain(`id: ${a}`);
    expect((await ok(r, ["sync"])).view).toEqual({ written: 0, removed: 0 }); // unchanged files are not rewritten
  });

  test("concurrent writers in 4 worktrees: every copy ends at the final rev", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const tops = [r, worktree(r, "w1"), worktree(r, "w2"), worktree(r, "w3")];
    await Promise.all(Array.from({ length: 24 }, (_, i) => ok(tops[i % 4]!, ["comment", id, `c${i}`], { actor: `a${i % 4}` })));
    const { rev } = await ok(r, ["show", id]);
    for (const top of tops) {
      expect(revIn(read(top, id))).toBe(rev);
      expect(read(top, id)).toContain("## Comments (24)");
    }
  }, 60_000);

  test("a broken view directory never fails a command", async () => {
    const r = project();
    const id = await newTicket(r);
    const dir = join(r, ".tickets", ".view");
    chmodSync(dir, 0o500);
    try {
      const c = await tkt(r, ["comment", id, "still works"]);
      expect(c.code).toBe(0);
      expect(c.err).toContain("could not update the rendered view");
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe("tkt init and git hooks", () => {
  function bareRepo(): string {
    const d = tempDir("tkt-init-");
    git(d, "init", "-q", "-b", "main");
    return d;
  }

  test("init creates the config, .gitignore and hooks; run again it changes nothing and says so", async () => {
    const r = bareRepo();
    const first = await tkt(r, ["init"]);
    expect(first.code).toBe(0);
    expect(readFileSync(join(r, ".tickets", ".gitignore"), "utf8")).toBe(".view/\n.live/\n*.tmp\n");
    for (const h of ["post-checkout", "post-merge", "post-rewrite"]) {
      expect(readFileSync(join(r, ".git", "hooks", h), "utf8")).toContain("sync --quiet");
    }
    const again = await tkt(r, ["init"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("Already initialized");
    expect(readFileSync(join(r, ".tickets", ".gitignore"), "utf8")).toBe(".view/\n.live/\n*.tmp\n");
  });

  test("init in an existing project adds missing .gitignore lines and leaves foreign hooks alone", async () => {
    const r = project();
    writeFileSync(join(r, ".tickets", ".gitignore"), "tickets.db\n*.tmp");
    mkdirSync(join(r, ".git", "hooks"), { recursive: true });
    writeFileSync(join(r, ".git", "hooks", "post-merge"), "#!/bin/sh\necho mine\n");
    const x = await tkt(r, ["init"]);
    expect(x.code).toBe(0);
    expect(readFileSync(join(r, ".tickets", ".gitignore"), "utf8")).toBe("tickets.db\n*.tmp\n.view/\n.live/\n");
    expect(readFileSync(join(r, ".git", "hooks", "post-merge"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(x.out).toContain("post-merge exists and is not tkt's");
    expect(readFileSync(join(r, ".git", "hooks", "post-checkout"), "utf8")).toContain("sync --quiet");
  });

  test("with core.hooksPath set, init prints the line to add instead of writing hooks", async () => {
    const r = project();
    git(r, "config", "core.hooksPath", ".husky");
    const x = await tkt(r, ["init"]);
    expect(x.out).toContain("core.hooksPath is .husky");
    expect(existsSync(join(r, ".git", "hooks", "post-checkout"))).toBe(false);
  });

  test("hooks refresh the view: a new worktree gets it, a merge updates what is merged here", async () => {
    const r = project();
    await tkt(r, ["init"]);
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = join(tempDir("tkt-wt-"), "agent-1");
    expect(gitTry(r, "worktree", "add", "-q", "-b", "agent-1", wt).code).toBe(0); // runs post-checkout
    expect(existsSync(viewOf(wt, id))).toBe(true);
    await ok(wt, ["update", id, "--status", "review"], { actor: "agent-1" });
    commitAll(wt, "review");
    expect(read(r, id)).toContain("Not merged");
    expect(gitTry(r, "merge", "-q", "--no-edit", "agent-1").code).toBe(0); // runs post-merge
    expect(read(r, id)).not.toContain("Not merged");
  });
});
