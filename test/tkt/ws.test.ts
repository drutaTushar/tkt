import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, commitAll, git, newTicket, ok, project, spawn, tempDir, tkt, worktree } from "./harness";

afterAll(cleanup);

// Workstreams and journals (docs/workstreams-design.md): tkt ws, tkt journal,
// tkt record, shapes, new --ws, the snapshot tables, the report, MCP.

const rec = (r: string, name: string, body: unknown, actor?: string) =>
  ok(r, ["record", name, "--stdin"], { stdin: JSON.stringify(body), ...(actor ? { actor } : {}) });

describe("workstreams", () => {
  test("record, ws, journal: one atomic write; merge patches; numbered entries and their queries", async () => {
    const r = project();
    const [a, b] = [await newTicket(r), await newTicket(r)];
    expect((await tkt(r, ["ws"])).out).toContain("No workstreams yet.");

    const first = await rec(r, "Auth", {
      state: { title: "Authentication", status: "design", summary: "Design agreed.", goal: "Sign in", phases: { p1: { name: "Email login", status: "todo" } }, design: { open: ["rotate?"] }, next: ["start p1"] },
      entry: { kind: "decision", title: "Refresh token in an httpOnly cookie", chosen: "cookie", why: "XSS" },
      tickets: { add: [a] },
    });
    expect(first).toMatchObject({ name: "auth", written: true, n: 1, progress: { total: 1, done: 0 }, conflicts: [], warnings: [] });
    expect(await rec(r, "auth", { entry: { title: "p1 started", kind: "step" } })).toMatchObject({ n: 2, rev: first.rev });
    const third = await rec(r, "auth", { state: { status: "testing", phases: { p1: { status: "done" }, p2: { name: "SSO" } }, design: null, next: ["fix " + b] }, tickets: { add: [b], remove: [a] } });
    expect(third.n).toBeNull();
    expect(third.rev).toBeGreaterThan(first.rev);

    const v = await ok(r, ["ws", "auth"]);
    expect(v.state).toEqual({ title: "Authentication", status: "testing", summary: "Design agreed.", goal: "Sign in", phases: { p1: { name: "Email login", status: "done" }, p2: { name: "SSO" } }, next: ["fix " + b] });
    expect(v.tickets.map((x: any) => x.id)).toEqual([b]);
    expect(v).toMatchObject({ title: "Authentication", status: "testing", journal: { count: 2 }, progress: { total: 1, done: 0 }, created_by: "tester", shape: null });
    expect(Object.keys(v.sections)).toEqual(["title", "status", "summary", "goal", "phases", "next"]);
    const text = (await tkt(r, ["ws", "auth"])).out;
    expect(text).toContain("auth · Authentication");
    expect(text).toContain("phases:\n  p1: name: Email login · status: done");
    expect(text).toContain(`next: fix ${b} (open)`); // ticket ids get their live status
    expect(text).toContain('last #2 "p1 started"');

    // Nothing changes: nothing is written.
    expect(await rec(r, "auth", { state: { status: "testing" }, tickets: { add: [b] } })).toMatchObject({ written: false, rev: third.rev });

    await rec(r, "notify", { entry: { title: "Queue chosen: Redis streams", kind: "decision" } }); // a journal-only name
    const list = await ok(r, ["ws"]);
    expect(list.map((w: any) => [w.name, w.rev === null, w.journal.count])).toEqual([["notify", true, 1], ["auth", false, 2]]);
    await rec(r, "notify", { state: { title: "Notifications", status: "done" } });
    expect((await ok(r, ["ws"])).map((w: any) => w.name)).toEqual(["auth"]); // done: hidden
    expect((await ok(r, ["ws", "--all"])).map((w: any) => w.name)).toEqual(["notify", "auth"]);

    expect((await ok(r, ["journal", "auth"])).map((e: any) => [e.n, e.kind, e.title])).toEqual([[1, "decision", "Refresh token in an httpOnly cookie"], [2, "step", "p1 started"]]);
    expect(await ok(r, ["journal", "auth", "1"])).toMatchObject([{ n: 1, entry: { chosen: "cookie", why: "XSS" }, actor: "tester" }]);
    expect((await ok(r, ["journal", "auth", "1..2"])).map((e: any) => e.n)).toEqual([1, 2]);
    expect((await ok(r, ["journal", "auth", "--after", "1"])).map((e: any) => e.n)).toEqual([2]);
    expect((await ok(r, ["journal", "auth", "--last", "1"])).map((e: any) => e.n)).toEqual([2]);
    expect((await ok(r, ["journal", "auth", "--kind", "decision"])).map((e: any) => e.n)).toEqual([1]);
    expect((await ok(r, ["journal", "auth", "--grep", "COOKIE refresh"])).map((e: any) => e.n)).toEqual([1]);
    expect((await ok(r, ["journal", "--grep", "decision"])).map((e: any) => [e.name, e.n])).toEqual([["auth", 1], ["notify", 1]]);
    expect(await ok(r, ["journal", "auth", "--count"])).toEqual({ count: 2 });
    expect(await ok(r, ["journal", "auth", "--since", "2000-01-01", "--until", "2000-12-31"])).toEqual([]);
    expect(await ok(r, ["journal", "auth", "--kinds"])).toEqual([
      { kind: "decision", count: 1, keys: ["kind", "title", "chosen", "why"], last_n: 1 },
      { kind: "step", count: 1, keys: ["title", "kind"], last_n: 2 },
    ]);
    expect(await ok(r, ["ws", "auth", "--section", "phases.p1"])).toEqual({ name: "auth", path: "phases.p1", value: { name: "Email login", status: "done" } });
    const log = await ok(r, ["ws", "auth", "--log"]);
    expect(log.map((c: any) => [c.op, c.add, c.remove])).toEqual([["create", [a], []], ["update", [b], [a]]]);
    expect(log[1].patch.design).toBeNull();

    // The record is in the repository: event files with a JSON body, committed like tickets.
    const status = git(r, "status", "--porcelain", "--untracked-files=all");
    expect(status).toMatch(/\.tickets\/ws\/[0-9a-f]\/s\.auth\/\d{8}T/);
    expect(status).toMatch(/\.tickets\/ws\/[0-9a-f]\/j\.auth\/\d{8}T/);
    const entryFile = status.split("\n").find((l) => l.includes("j.auth"))!.slice(3);
    expect(readFileSync(join(r, entryFile), "utf8")).toMatch(/^---\nop: entry\nactor: tester\nparents: \[.*\]\nn: "1"\n---\n\n\{\n  "kind": "decision",/);

    // The snapshot and the report.
    expect(await ok(r, ["query", "SELECT name, status, tickets_total, journal_count, json_extract(state, '$.phases.p1.status') AS p1 FROM workstreams ORDER BY name"])).toEqual([
      { name: "auth", status: "testing", tickets_total: 1, journal_count: 2, p1: "done" },
      { name: "notify", status: "done", tickets_total: 0, journal_count: 1, p1: null },
    ]);
    expect(await ok(r, ["query", "SELECT n, json_extract(entry, '$.why') AS why FROM journal WHERE name = 'auth' AND kind = 'decision'"])).toEqual([{ n: 1, why: "XSS" }]);
    expect(await ok(r, ["query", "SELECT name, ticket_id FROM workstream_tickets"])).toEqual([{ name: "auth", ticket_id: b }]);
    const rep = await ok(r, ["report", "--template", "workstreams"]);
    expect(rep.sections.active.map((x: any) => x.name)).toEqual(["auth"]);
    expect(rep.sections.not_done.map((x: any) => x.id)).toEqual([b]);
    expect(rep.sections.journal.length).toBe(3);
    expect(rep.markdown).toContain("## Tickets not done yet");

    // new --ws: file a ticket into a workstream; a wrong name files nothing.
    const c = await ok(r, ["new", "bug", "--title", "Found while testing", "--ws", "auth"]);
    expect(c.ws).toBe("auth");
    expect((await ok(r, ["ws", "auth"])).tickets.map((x: any) => x.id).sort()).toEqual([b, c.id].sort());
    const before = (await ok(r, ["list"])).length;
    const bad = await tkt(r, ["new", "bug", "--title", "x", "--ws", "nope", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.errJson.error).toContain("No workstream nope");
    expect((await ok(r, ["list"])).length).toBe(before);

    // Errors say what to do; nothing is written.
    for (const [body, name, error] of [
      [{ entry: { title: "x" }, state: { status: "x" } }, "new1", 'needs a "title"'],
      [{ tickets: { add: [a] } }, "new2", 'the first record needs "state" with a "title"'],
      [{ state: { title: null } }, "auth", 'needs a "title"'],
      [{ entry: { kind: "x" } }, "auth", 'A journal entry needs a "title"'],
      [{ entry: { title: "x" }, oops: 1 }, "auth", 'Unknown key "oops"'],
      [{ tickets: { add: ["20261208-00000000"] } }, "auth", "Ticket 20261208-00000000 not found."],
      [{ state: { status: "in progress" } }, "auth", '"status" is one short word'],
      [{ state: { shape: "nope" } }, "auth", "No shape nope. Shapes: feature, investigation, migration."],
      [{}, "auth", "Nothing to record"],
      [{ entry: { title: "x" } }, "Bad Name", 'Workstream name "Bad Name" may only have'],
    ] as const) {
      const res = await tkt(r, ["record", name, "--stdin", "--json"], { stdin: JSON.stringify(body) });
      expect(res.code).toBe(1);
      expect(res.errJson.error).toContain(error);
    }
    const stale = await tkt(r, ["record", "auth", "--stdin", "--json"], { stdin: JSON.stringify({ state: { next: [] }, if_rev: first.rev }) });
    expect(stale.code).toBe(3);
    expect((await ok(r, ["ws", "auth"])).state.next).toEqual(["fix " + b]);
    expect((await tkt(r, ["ws", "nope", "--json"])).errJson.error).toBe("No workstream nope. Workstreams: auth, notify.") // most recently changed first;
    const big = await tkt(r, ["record", "auth", "--stdin", "--json"], { stdin: JSON.stringify({ state: { notes: "x".repeat(70_000) } }) });
    expect(big.errJson.error).toContain("the limit is 64 KB");
    expect((await rec(r, "auth", { entry: { title: "long", text: "y".repeat(5000) } })).warnings[0]).toContain("keep entries short");
  }, 60_000);

  test("seven sessions record at once: every entry numbered once, every patch kept", async () => {
    const r = project();
    await rec(r, "auth", { state: { title: "A", phases: {} } });
    const runs = await Promise.all([...Array(7).keys()].map(async (i) => {
      const p = spawn(r, ["record", "auth", "--stdin", "--json"], { actor: `agent-${i}`, stdin: JSON.stringify({ state: { phases: { [`p${i}`]: { status: "done" } } }, entry: { title: `step ${i}` } }) });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    }));
    for (const x of runs) expect(x).toMatchObject({ code: 0 });
    const entries = await ok(r, ["journal", "auth"]);
    expect(entries.map((e: any) => e.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(entries.map((e: any) => e.title)).size).toBe(7);
    const v = await ok(r, ["ws", "auth"]);
    expect(Object.keys(v.state.phases).sort()).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6"]);
    expect(v.conflicts).toEqual([]);
  }, 60_000);

  test("worktrees share the live view; two clones that edit one leaf conflict after a merge, and one more write resolves it", async () => {
    const seed = project();
    await rec(seed, "auth", { state: { title: "A", phases: { p1: { status: "todo" } } }, entry: { title: "start" } });
    const wt = worktree(seed, "feature");
    await rec(wt, "auth", { state: { phases: { p2: { status: "todo" } } }, entry: { title: "from the worktree" } }, "wt");
    expect((await ok(seed, ["journal", "auth"])).map((e: any) => [e.n, e.actor])).toEqual([[1, "tester"], [2, "wt"]]);
    expect(Object.keys((await ok(seed, ["ws", "auth"])).state.phases)).toEqual(["p1", "p2"]);
    expect(Object.keys((await ok(seed, ["ws", "auth", "--branch"])).state.phases)).toEqual(["p1"]); // not merged here
    expect((await ok(seed, ["journal", "auth", "--branch"])).map((e: any) => e.n)).toEqual([1]);

    commitAll(seed, "auth");
    const origin = join(tempDir("tkt-origin-"), "o.git");
    git(seed, "clone", "-q", "--bare", seed, origin);
    const m1 = join(tempDir("tkt-m1-"), "r"), m2 = join(tempDir("tkt-m2-"), "r");
    git(seed, "clone", "-q", origin, m1);
    git(seed, "clone", "-q", origin, m2);
    await rec(m1, "auth", { state: { phases: { p1: { status: "done" } }, summary: "from m1" }, entry: { title: "m1" } }, "m1");
    await rec(m2, "auth", { state: { phases: { p1: { status: "testing" } }, next: ["from m2"] }, entry: { title: "m2" } }, "m2");
    commitAll(m1, "m1");
    git(m1, "push", "-q", "origin", "main");
    git(m2, "fetch", "-q");
    const v = await ok(m2, ["ws", "auth"]);
    expect(v.conflicts.map((c: any) => [c.path, c.values.map((x: any) => x.value).sort()])).toEqual([["phases.p1.status", ["done", "testing"]]]);
    expect(v.state).toMatchObject({ summary: "from m1", next: ["from m2"] }); // different leaves merged
    expect((await ok(m2, ["journal", "auth"])).map((e: any) => [e.n, e.title])).toEqual([[1, "start"], [2, "m1"], [2, "m2"]]); // both #2 kept
    expect((await ok(m2, ["journal", "auth", "2"])).length).toBe(2);
    expect((await tkt(m2, ["ws", "auth"])).out).toContain("⚠ conflicted phases.p1.status:");
    const resolved = await rec(m2, "auth", { state: { phases: { p1: { status: "done" } } } }, "m2");
    expect(resolved.conflicts).toEqual([]);
    commitAll(m2, "resolve");
    git(m2, "pull", "-q", "--no-rebase", "--no-edit");
    const merged = await ok(m2, ["ws", "auth", "--branch"]);
    expect(merged.conflicts).toEqual([]);
    expect(merged.state.phases.p1.status).toBe("done");

    // sync --rebuild rebuilds the workstream index too, from the files.
    await ok(m2, ["sync", "--rebuild"]);
    expect((await ok(m2, ["ws", "auth"])).state.phases.p1.status).toBe("done");
  }, 60_000);

  test("shapes: built-in starters, the repository's own, default.json; warn and enforce; reads list problems", async () => {
    const r = project();
    const shapes = await ok(r, ["ws", "--shapes"]);
    expect(shapes.map((s: any) => [s.name, s.source, s.check])).toEqual([["feature", "built-in", "warn"], ["investigation", "built-in", "warn"], ["migration", "built-in", "warn"]]);
    const feature = await ok(r, ["ws", "--shape", "feature"]);
    expect(feature.state.required).toEqual(["goal", "phases", "next"]);
    expect(feature.example.shape).toBe("feature");

    const w = await rec(r, "auth", { state: { title: "A", shape: "feature", goal: "g", phases: { p1: { name: "x", status: "started" } } } });
    expect(w.written).toBe(true);
    expect(w.warnings).toEqual(["shape feature: next: is missing", "shape feature: phases.p1.status: must be one of \"todo\", \"in-progress\", \"testing\", \"done\", \"dropped\", not \"started\""]);
    expect((await ok(r, ["ws", "auth"])).shape_problems).toHaveLength(2);
    expect((await rec(r, "auth", { entry: { kind: "test-run", title: "t", suite: "e2e", passed: 1 } })).warnings).toEqual(["shape feature, kind test-run: entry.failed: is missing"]);
    expect((await rec(r, "auth", { entry: { kind: "my-own-kind", title: "free" } })).warnings).toEqual([]); // kinds it does not list stay free
    expect((await rec(r, "auth", { state: { phases: { p1: { status: "todo" } }, next: ["n"], extra: { any: "thing" } } })).warnings).toEqual([]); // unlisted keys are free

    // The repository's own shape replaces a built-in one; enforce refuses, listing every problem.
    mkdirSync(join(r, ".tickets", "shapes"));
    writeFileSync(join(r, ".tickets", "shapes", "feature.json"), JSON.stringify({ description: "ours", check: "enforce", state: { required: ["goal", "owner"] }, kinds: { step: { required: ["title", "what"] } } }));
    expect((await ok(r, ["ws", "--shapes"])).find((s: any) => s.name === "feature")).toMatchObject({ source: "project", check: "enforce", description: "ours" });
    const refused = await tkt(r, ["record", "auth", "--stdin", "--json"], { stdin: JSON.stringify({ state: { goal: "g2" }, entry: { kind: "step", title: "s" } }) });
    expect(refused.code).toBe(1);
    expect(refused.errJson.error).toContain("Nothing was written");
    expect(refused.errJson.error).toContain("owner: is missing");
    expect(refused.errJson.error).toContain("entry.what: is missing");
    expect((await ok(r, ["ws", "auth"])).state.goal).toBe("g");
    expect((await ok(r, ["ws", "auth"])).shape_problems).toEqual(["owner: is missing"]); // reads are never blocked
    expect((await rec(r, "auth", { state: { owner: "alice" }, entry: { kind: "step", title: "s", what: "w" } })).written).toBe(true);

    // default.json applies to workstreams that name no shape.
    writeFileSync(join(r, ".tickets", "shapes", "default.json"), JSON.stringify({ check: "warn", state: { required: ["next"] } }));
    expect((await rec(r, "other", { state: { title: "O" } })).warnings).toEqual(["shape default: next: is missing"]);
    writeFileSync(join(r, ".tickets", "shapes", "broken.json"), "{ nope");
    expect((await tkt(r, ["ws", "--shape", "broken", "--json"])).errJson.error).toContain("is not valid JSON");

    // Display hints: the built-ins have them; a workstream's view carries its shape's; bad hints are refused with what is wrong.
    expect(feature.display.sections.phases).toEqual({ view: "steps", title: "name", status: "status" });
    expect((await ok(r, ["ws", "--shape", "migration"])).display.statuses).toEqual({ "rolled-back": "waiting" });
    writeFileSync(join(r, ".tickets", "shapes", "release.json"), JSON.stringify({
      check: "guide", display: { sections: { gates: { view: "table", title: "gate", place: "side" } }, statuses: { shipped: "done" }, kinds: { deploy: "teal" } },
    }));
    await rec(r, "rel", { state: { title: "R", shape: "release", gates: { qa: { gate: "QA", status: "shipped" } } } });
    expect((await ok(r, ["ws", "rel"])).shape).toEqual({
      name: "release", check: "guide", display: { sections: { gates: { view: "table", title: "gate", place: "side" } }, statuses: { shipped: "done" }, kinds: { deploy: "teal" } },
    });
    expect((await ok(r, ["ws", "other"])).shape).toEqual({ name: "default", check: "warn" }); // no display block, no display key
    const badHint = async (display: unknown) => {
      writeFileSync(join(r, ".tickets", "shapes", "bad.json"), JSON.stringify({ display }));
      return (await tkt(r, ["ws", "--shape", "bad", "--json"])).errJson.error;
    };
    expect(await badHint({ sections: { a: { view: "pie" } } })).toBe(".tickets/shapes/bad.json: display.sections.a.view must be one of steps, list, table, checklist, bullets, links, fields, text, not \"pie\".");
    expect(await badHint({ sections: { a: { colour: "red" } } })).toContain('display.sections.a: unknown key "colour" (known: view, title, status, place)');
    expect(await badHint({ statuses: { shipped: "green" } })).toContain("display.statuses.shipped must be one of done, active, todo, waiting, failed, dropped");
    expect(await badHint({ kinds: { deploy: "orange" } })).toContain("display.kinds.deploy must be one of blue, purple, green, amber, red, grey, teal, pink");
    expect(await badHint({ tiles: [] })).toContain('display: unknown key "tiles"');
    expect(await badHint([])).toContain("display must be an object");
  }, 60_000);

  test("mcp: initialize, tools/list, record and read over stdio", async () => {
    const r = project();
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "record", arguments: { name: "auth", state: { title: "A", next: ["x"] }, entry: { title: "first" } } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read", arguments: { name: "auth" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read", arguments: { name: "auth", journal: { full: true } } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "record", arguments: { name: "auth", entry: {} } } },
      { jsonrpc: "2.0", id: 7, method: "nope" },
    ];
    const p = spawn(r, ["mcp"], { actor: "mcp-agent", stdin: msgs.map((m) => JSON.stringify(m)).join("\n") + "\n" });
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    const res = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(res.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6, 7]); // no answer to the notification
    expect(res[0].result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "tkt" }, capabilities: { tools: {} } });
    expect(res[1].result.tools.map((x: any) => x.name)).toEqual(["record", "read"]);
    const body = (i: number) => JSON.parse(res[i].result.content[0].text);
    expect(body(2)).toMatchObject({ name: "auth", written: true, n: 1 });
    expect(body(3)).toMatchObject({ name: "auth", state: { title: "A", next: ["x"] }, created_by: "mcp-agent" });
    expect(body(4)).toMatchObject([{ n: 1, entry: { title: "first" }, actor: "mcp-agent" }]);
    expect(res[5].result.isError).toBe(true);
    expect(res[5].result.content[0].text).toContain('needs a "title"');
    expect(res[6].error.code).toBe(-32601);
  }, 30_000);
});
