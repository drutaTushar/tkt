import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { serialize } from "../../src/markdown";
import type { Ticket as V1 } from "../../src/schema";
import { cleanup, commitAll, git, gitTry, ok, project, tkt, worktree } from "./harness";

afterAll(cleanup);

// tkt migrate (docs/tkt-v2-spec.md §8): v1 files → events; idempotent.

function v1(id: string, over: Partial<V1> = {}): V1 {
  return {
    id, title: "Login fails", type: "Bug", status: "open", severity: "Major", priority: "P1", component: "Auth",
    labels: ["mobile"], reporter: "Alice Smith", assignee: "", reproducible: true, repro_rate: 50, environment: "Dev",
    affected_version: "1.2", date_observed: "2026-04-26", screenshot: "", logfile: "",
    description: "Steps:\n\n---\n\n1. open", created_at: "2026-04-26T10:00:00.000Z", updated_at: "2026-04-26T11:00:00.000Z",
    rev: 7, extra: { customer: "ACME" },
    comments: [
      { author: "bob", body: "Seen on iOS", created_at: "2026-04-26T10:30:00.000Z" },
      { author: "Alice Smith", body: "Same here", created_at: "2026-04-26T10:45:00.000Z" },
    ],
    ...over,
  };
}

function writeV1(r: string, t: V1, shard = "3"): string {
  mkdirSync(join(r, ".tickets", shard), { recursive: true });
  const path = join(r, ".tickets", shard, `${t.id}.md`);
  writeFileSync(path, serialize(t));
  return path;
}

describe("tkt migrate", () => {
  test("a v1 ticket becomes a dated migrate event by its reporter plus one event per comment", async () => {
    const r = project();
    const path = writeV1(r, v1("20260426-7a23"));
    writeFileSync(join(r, ".tickets", "tickets.db"), "v1 index");
    const m = await ok(r, ["migrate"]);
    expect(m.tickets).toEqual([expect.objectContaining({ id: "20260426-7a23", kind: "new", events: 3, comments: 2 })]);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(r, ".tickets", "tickets.db"))).toBe(false);
    expect(readFileSync(join(m.backup, "3", "20260426-7a23.md"), "utf8")).toContain("Login fails");

    const t = await ok(r, ["show", "20260426-7a23"]);
    expect(t.fields).toMatchObject({
      title: "Login fails", status: "open", priority: "P1", component: "Auth", reporter: "alice_smith",
      reproducible: "true", repro_rate: "50", affected_version: "1.2", customer: "ACME",
      description: "Steps:\n\n---\n\n1. open",
    });
    expect(t.sets.labels).toEqual(["mobile"]);
    expect(t.created_at).toBe("2026-04-26T10:00:00.000Z");
    expect(t.comments.map((c: any) => [c.actor, c.at, c.body])).toEqual([
      ["bob", "2026-04-26T10:30:00.000Z", "Seen on iOS"],
      ["alice_smith", "2026-04-26T10:45:00.000Z", "Same here"],
    ]);
    const log = await ok(r, ["log", "20260426-7a23"]);
    expect(log.map((e: any) => [e.op, e.actor])).toEqual([["migrate", "alice_smith"], ["comment", "bob"], ["comment", "alice_smith"]]);
    expect((await tkt(r, ["config", "validate"])).code).toBe(0);
    expect((await ok(r, ["migrate"])).tickets).toEqual([]); // nothing left
  });

  test("--dry-run writes nothing", async () => {
    const r = project();
    const path = writeV1(r, v1("20260426-0001"));
    const d = await ok(r, ["migrate", "--dry-run"]);
    expect(d).toMatchObject({ dry_run: true, tickets: [{ id: "20260426-0001", kind: "new" }] });
    expect(existsSync(path)).toBe(true);
    expect(readdirSync(join(r, ".tickets")).filter((f) => /^[0-9a-f]$/.test(f))).toEqual(["3"]);
  });

  test("one unreadable file stops everything before any write", async () => {
    const r = project();
    const good = writeV1(r, v1("20260426-0002"));
    mkdirSync(join(r, ".tickets", "4"));
    writeFileSync(join(r, ".tickets", "4", "20260426-0003.md"), "no frontmatter here");
    const x = await tkt(r, ["migrate"]);
    expect(x.code).toBe(1);
    expect(x.err).toContain("Nothing was migrated");
    expect(x.err).toContain("20260426-0003.md");
    expect(existsSync(good)).toBe(true);
    expect((await tkt(r, ["list"])).code).toBe(1); // still v1: blocked
  });

  test("values the config does not know are kept and reported, not refused", async () => {
    const r = project();
    writeV1(r, v1("20260426-0004", { component: "Payments", labels: ["Mobile", "legacy"] }));
    const m = await ok(r, ["migrate"]);
    expect(m.tickets[0].notes.join("\n")).toContain('component "Payments" is not in config.yml');
    const t = await ok(r, ["show", "20260426-0004"]);
    expect(t.fields.component).toBe("Payments");
    expect(t.sets.labels).toEqual(["legacy", "mobile"]);
    expect((await tkt(r, ["config", "validate"])).code).toBe(1);
  });

  test("a late branch that edited a v1 file: keep the file, migrate again, only its changes are added", async () => {
    const r = project();
    const id = "20260426-0005";
    writeV1(r, v1(id));
    commitAll(r, "v1 ticket");
    const late = worktree(r, "late"); // branched before the migration
    await ok(r, ["migrate"]);
    commitAll(r, "ticket: migrate to v2");
    await ok(r, ["claim", id], { actor: "agent-1" }); // v2 work on main after the migration
    await ok(r, ["update", id, "--add-label", "regression"], { actor: "agent-1" });
    commitAll(r, "claim");

    // On the late branch, someone edits the v1 file: a new severity, a label removed, one more comment.
    const t = v1(id, { severity: "Critical", labels: [] });
    t.comments.push({ author: "carol", body: "Fixed in 1.3?", created_at: "2026-04-27T09:00:00.000Z" });
    writeV1(late, t);
    commitAll(late, "edit v1 ticket");
    git(late, "worktree", "remove", "--force", late); // the branch stays
    const merge = gitTry(r, "merge", "--no-edit", "late");
    expect(merge.code).not.toBe(0); // modify/delete conflict on the v1 file
    expect(merge.out).toContain("CONFLICT (modify/delete)");
    git(r, "add", join(".tickets", "3", `${id}.md`)); // keep the v1 file

    const m = await ok(r, ["migrate"]);
    expect(m.tickets).toEqual([expect.objectContaining({ id, kind: "update", events: 2, comments: 1 })]);
    git(r, "add", ".tickets");
    git(r, "commit", "-q", "--no-edit");
    const after = await ok(r, ["show", id, "--branch"]);
    expect(after.fields).toMatchObject({ severity: "Critical", assignee: "agent-1", status: "in-progress" }); // later v2 changes kept
    expect(after.sets.labels).toEqual(["regression"]); // mobile removed by the branch, regression added on main
    expect(after.comments.map((c: any) => c.body)).toEqual(["Seen on iOS", "Same here", "Fixed in 1.3?"]);
    expect((await ok(r, ["migrate"])).tickets).toEqual([]);
  });
});
