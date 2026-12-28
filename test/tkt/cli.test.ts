import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { CONFIG, cleanup, commitAll, newTicket, ok, project, tkt, worktree } from "./harness";

afterAll(cleanup);

// tkt commands on the ledger: validation, flags, output, the v1 behaviours
// that must survive. Factory-facing guarantees are in test/contract/.

describe("creating and reading", () => {
  test("positional type, canonical enum spelling, reporter from TKT_ACTOR, one event file", async () => {
    const r = project();
    const id = await newTicket(r, ["--severity", "critical", "--component", "auth", "--labels", "Regression,mobile"]);
    expect(id).toMatch(/^\d{8}-[0-9a-f]{8}$/);
    const t = await ok(r, ["show", id]);
    expect(t.fields).toMatchObject({ type: "Bug", severity: "Critical", component: "Auth", status: "open", reporter: "tester" });
    expect(t.sets).toEqual({ labels: ["mobile", "regression"], depends_on: [] });
    expect(t.reporter).toBe("tester");
    const files = readdirSync(join(r, ".tickets"), { recursive: true }).map(String).filter((f) => f.includes(`${id}/`) && f.endsWith(".md")); // event files, not .view/
    expect(files.length).toBe(1);
    expect(readFileSync(join(r, ".tickets", files[0]!), "utf8")).toContain("op: create");
  });

  test("invalid values, unknown fields, unknown flags and bad ids are errors (exit 1), with JSON on stderr", async () => {
    const r = project();
    const bad = await tkt(r, ["new", "bug", "--title", "x", "--component", "Nope", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.errJson).toEqual({ error: expect.stringContaining('Invalid component "Nope"'), code: 1 });
    expect((await tkt(r, ["new", "bug", "--title", "x", "--sevrity", "Major"])).code).toBe(1);
    expect((await tkt(r, ["new", "bug", "--title", "x", "--labels", "nope"])).err).toContain('Invalid label "nope"');
    expect((await tkt(r, ["new", "bug", "--title", " "])).err).toContain("needs a title"); // never an empty ticket
    expect((await tkt(r, ["new", "bug"])).err).toContain("Usage: tkt new"); // no form any more: flags or --stdin
    expect((await tkt(r, ["show", "../../etc"])).err).toContain("Invalid ticket id");
    const missing = await tkt(r, ["show", "20261208-00000000", "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.errJson.error).toContain("not found");
    expect((await tkt(r, ["frobnicate"])).code).toBe(1);
  });

  test("--stdin (and v1's --json without field flags) read a JSON object; descriptions keep every line", async () => {
    const r = project();
    const desc = "keep\n\n---\n\nall of this"; // texts are stored without trailing whitespace
    const a = await tkt(r, ["new", "bug", "--stdin"], { stdin: JSON.stringify({ title: "From JSON", description: desc, labels: ["mobile"] }) });
    expect(a.code).toBe(0);
    const b = await tkt(r, ["new", "bug", "--json"], { stdin: JSON.stringify({ title: "v1 style" }) });
    expect(b.code).toBe(0);
    expect(b.json.changed).toBe(true);
    const id = a.out.match(/Created (\S+):/)![1]!;
    for (let i = 0; i < 3; i++) await ok(r, ["comment", id, `c${i}`]);
    await ok(r, ["update", id, "--title", "Login: broken"]);
    const t = await ok(r, ["show", id]);
    expect(t.fields.description).toBe(desc);
    expect(t.fields.title).toBe("Login: broken");
    expect(t.sets.labels).toEqual(["mobile"]);
    expect(t.comments.map((c: any) => c.body)).toEqual(["c0", "c1", "c2"]);
  });

  test("switches never swallow the next word: comment <id> --json <text>", async () => {
    const r = project();
    const id = await newTicket(r);
    const c = await tkt(r, ["comment", id, "--json", "hello", "world"]);
    expect(c.code).toBe(0);
    expect((await ok(r, ["show", id])).comments[0].body).toBe("hello world");
    const s = await tkt(r, ["comment", id, "--stdin", "--json"], { stdin: "line 1\nline 2\n" });
    expect(s.code).toBe(0);
    expect((await ok(r, ["show", id])).comments[1].body).toBe("line 1\nline 2");
  });

  test("log: every event oldest first, with actor, op and changes", async () => {
    const r = project();
    const id = await newTicket(r, [], { actor: "alice" });
    await ok(r, ["claim", id], { actor: "bob" });
    await ok(r, ["comment", id, "on it"], { actor: "bob" });
    const log = await ok(r, ["log", id]);
    expect(log.map((e: any) => [e.actor, e.op])).toEqual([["alice", "create"], ["bob", "claim"], ["bob", "comment"]]);
    expect(log[1].set).toEqual({ assignee: "bob", status: "in-progress" });
    expect(log[1].parents).toEqual([log[0].event]);
    expect(log[2]).toMatchObject({ body: "on it", here: true, branches: ["main"] });
    expect((await tkt(r, ["log", id])).out).toMatch(/bob\s+claim\s+assignee="bob"/);
  });

  test("version", async () => {
    const v = await ok(project(), ["version"]);
    expect(v).toEqual({ tkt: expect.any(String), contract: 1, store: expect.any(Number) });
  });
});

describe("updating", () => {
  test("labels and depends_on are set to the given list: the difference is recorded", async () => {
    const r = project();
    const dep = await newTicket(r);
    const id = await newTicket(r, ["--labels", "mobile"]);
    await ok(r, ["update", id, "--labels", "regression", "--depends-on", dep]);
    const log = await ok(r, ["log", id]);
    expect(log.at(-1)).toMatchObject({ add: { labels: ["regression"], depends_on: [dep] }, remove: { labels: ["mobile"] } });
    expect((await ok(r, ["show", id])).sets).toEqual({ labels: ["regression"], depends_on: [dep] });
  });

  test("--add-label / --remove-label change only the named labels, even ones just added elsewhere", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "a");
    await ok(wt, ["update", id, "--add-label", "mobile"], { actor: "agent-a" });
    await ok(r, ["update", id, "--add-label", "Regression"], { actor: "agent-b" });
    expect((await ok(r, ["show", id])).sets.labels).toEqual(["mobile", "regression"]);
    expect((await ok(r, ["log", id])).at(-1)).toMatchObject({ add: { labels: ["regression"] }, remove: {} });
    await ok(r, ["update", id, "--remove-label", "MOBILE,nope"]);
    expect((await ok(r, ["show", id])).sets.labels).toEqual(["regression"]);
    expect(await ok(r, ["update", id, "--add-label", "regression"])).toMatchObject({ changed: false });
    expect((await tkt(r, ["update", id, "--add-label", "bogus"])).err).toContain('Invalid label "bogus"');
    expect((await tkt(r, ["update", id, "--labels", "mobile", "--add-label", "regression"])).err).toContain("not both");
  });

  test("depends_on must name existing other tickets", async () => {
    const r = project();
    const id = await newTicket(r);
    expect((await tkt(r, ["update", id, "--depends-on", id])).err).toContain("cannot depend on itself");
    expect((await tkt(r, ["update", id, "--depends-on", "20261208-00000000"])).err).toContain("not found");
    expect((await tkt(r, ["new", "task", "--title", "x", "--depends-on", "nope"])).err).toContain("ticket nope not found");
    expect((await tkt(r, ["new", "task", "--title", "x", "--depends-on", "../x"])).err).toContain("Invalid ticket id");
  });

  test("a no-op update writes nothing, but still fails if its condition does", async () => {
    const r = project();
    const id = await newTicket(r);
    const same = await ok(r, ["update", id, "--status", "open"]);
    expect(same).toMatchObject({ changed: false, event: null, path: null });
    const stale = await tkt(r, ["update", id, "--status", "open", "--if", "status=closed", "--json"]);
    expect(stale.code).toBe(3);
    const { rev } = await ok(r, ["show", id]);
    await ok(r, ["comment", id, "meanwhile"], { actor: "bob" });
    const staleRev = await tkt(r, ["update", id, "--status", "open", "--if-rev", String(rev), "--json"]);
    expect(staleRev.code).toBe(3);
    expect(staleRev.errJson.changes).toEqual([expect.objectContaining({ actor: "bob", op: "comment" })]); // same answer as a real write
    expect((await ok(r, ["log", id])).length).toBe(2);
  });

  test("--description requires --if-rev; --if accepts one of several values with |", async () => {
    const r = project();
    const id = await newTicket(r);
    expect((await tkt(r, ["update", id, "--description", "new"])).code).toBe(1);
    const { rev } = await ok(r, ["show", id]);
    await ok(r, ["update", id, "--description", "new", "--if-rev", String(rev)]);
    expect((await ok(r, ["show", id])).fields.description).toBe("new");
    await ok(r, ["update", id, "--status", "review", "--if", "status=open|in-progress"]);
    const no = await tkt(r, ["update", id, "--status", "closed", "--if", "status=open|in-progress"]);
    expect(no.code).toBe(3);
    expect(no.err).toContain('one of "open", "in-progress"');
    expect((await tkt(r, ["update", id, "--status", "x", "--if", "bogus=1"])).code).toBe(1);
  });

  test("workflow.require_actor: writes fail without TKT_ACTOR, reads still work", async () => {
    const r = project(CONFIG + "workflow: {require_actor: true}\n");
    const id = await newTicket(r);
    const w = await tkt(r, ["comment", id, "x"], { actor: null });
    expect(w.code).toBe(1);
    expect(w.err).toContain("TKT_ACTOR");
    expect((await tkt(r, ["show", id], { actor: null })).code).toBe(0);
  });

  test("a workflow naming an unknown status is a config error", async () => {
    const r = project(CONFIG + "workflow: {claimed: doing}\n");
    const x = await tkt(r, ["list"]);
    expect(x.code).toBe(1);
    expect(x.err).toContain('"doing" is not one of the statuses');
  });
});

describe("listing", () => {
  test("filters: comma lists, empty value = empty field, --label; sorted by priority then severity", async () => {
    const r = project();
    const a = await newTicket(r, ["--priority", "P3"]);
    const b = await newTicket(r, ["--priority", "P0", "--labels", "mobile"]);
    const c = await newTicket(r, ["--priority", "P0", "--severity", "Blocker"]);
    await ok(r, ["claim", a], { actor: "x" });
    expect((await ok(r, ["list"])).map((t: any) => t.id)).toEqual([c, b, a]);
    expect((await ok(r, ["list", "--assignee", ""])).map((t: any) => t.id)).toEqual([c, b]);
    expect((await ok(r, ["list", "--status", "open,in-progress"])).length).toBe(3);
    expect((await ok(r, ["list", "--label", "mobile"])).map((t: any) => t.id)).toEqual([b]);
    const item = (await ok(r, ["list"]))[0];
    expect(Object.keys(item).sort()).toEqual(["conflicts", "created_at", "fields", "id", "rev", "sets", "unmerged", "updated_at"]);
    expect(item.fields.description).toBeUndefined();
  });

  test("--ready: claimable, unassigned, and every dependency done", async () => {
    const r = project();
    const dep = await newTicket(r);
    const blocked = await newTicket(r, ["--depends-on", dep]);
    const free = await newTicket(r);
    const ids = async () => (await ok(r, ["list", "--ready"])).map((t: any) => t.id).sort();
    expect(await ids()).toEqual([dep, free].sort());
    await ok(r, ["claim", free], { actor: "a" });
    expect(await ids()).toEqual([dep]);
    await ok(r, ["update", dep, "--status", "wontfix"]);
    expect(await ids()).toEqual([blocked]);
  });

  test("--branch and --unmerged: changes made in another worktree", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent1");
    await ok(wt, ["update", id, "--status", "review"], { actor: "agent1" });
    expect((await ok(r, ["list", "--unmerged"])).map((t: any) => t.id)).toEqual([id]);
    expect((await ok(wt, ["list", "--unmerged"]))).toEqual([]);
    expect((await ok(r, ["show", id])).fields.status).toBe("review");
    expect((await ok(r, ["show", id, "--branch"])).fields.status).toBe("open");
    expect((await ok(r, ["list", "--branch"]))[0].fields.status).toBe("open");
    expect((await tkt(r, ["list"])).out).toContain("⎇");
  });
});

describe("query, report, schema, validate", () => {
  test("query runs on a read-only snapshot with tickets, comments and events", async () => {
    const r = project();
    const id = await newTicket(r, ["--labels", "mobile"]);
    await ok(r, ["comment", id, "hi"], { actor: "bob" });
    const rows = (await tkt(r, ["query", "SELECT t.id, t.labels, c.author, (SELECT COUNT(*) FROM events e WHERE e.ticket_id = t.id) AS n FROM tickets t JOIN comments c ON c.ticket_id = t.id", "--json"])).json;
    expect(rows).toEqual([{ id, labels: "mobile", author: "bob", n: 2 }]);
    const del = await tkt(r, ["query", "DELETE FROM tickets"]);
    expect(del.code).toBe(1);
    expect(del.err).toContain("readonly");
  });

  test("report: the built-in templates run in a fresh project; --list names them with their parameters", async () => {
    const r = project();
    const id = await newTicket(r, ["--component", "Auth"]);
    for (const tpl of ["summary", "weekly", "activity"]) {
      const x = await tkt(r, ["report", "--template", tpl]);
      expect(x.err).toBe("");
      expect(x.code).toBe(0);
    }
    expect((await tkt(r, ["report"])).out).toContain("# test — Ticket Summary");
    expect((await tkt(r, ["report", "--template", "component", "--component", "auth"])).out).toContain(id); // any case
    const need = await tkt(r, ["report", "--template", "component"]);
    expect(need.code).toBe(1);
    expect(need.err).toContain(`Report "component" needs --component <value>.`);
    const list = await ok(r, ["report", "--list"]);
    expect(list.map((x: any) => [x.template, x.source])).toEqual([["activity", "built-in"], ["summary", "built-in"], ["weekly", "built-in"], ["component", "built-in"], ["workstreams", "built-in"]]);
    expect(list[0]).toMatchObject({ title: "test — Activity by day", params: [{ name: "by", default: "day", choices: ["day", "week"] }, { name: "last", default: "14", choices: [] }] });
    expect(list[3].params).toEqual([{ name: "component", default: "", choices: [] }]);
    expect((await tkt(r, ["query", "SELECT name, position, done FROM statuses WHERE done = 1", "--json"])).json)
      .toEqual([{ name: "closed", position: 4, done: 1 }, { name: "wontfix", position: 5, done: 1 }]);
  });

  test("report --json: every section's rows, the parameters used, the layout; activity counts by day and by week", async () => {
    const r = project();
    const a = await newTicket(r, ["--title", "First"], { actor: "carol" });
    const b = await newTicket(r, ["--title", "Second"], { actor: "carol" });
    await ok(r, ["claim", a], { actor: "carol" });
    await ok(r, ["update", a, "--status", "closed"], { actor: "bob" });
    await ok(r, ["comment", b, "looks fine"], { actor: "alice" });

    const x = await ok(r, ["report", "--template", "activity"]);
    expect(x).toMatchObject({ template: "activity", source: "built-in", title: "test — Activity by day", scope: "live" });
    expect(x.params.map((p: any) => [p.name, p.value])).toEqual([["by", "day"], ["last", "14"]]);
    // Today as tkt sees it: its local time zone, which bun test (UTC) does not share.
    const [{ today }] = await ok(r, ["query", "SELECT date('now', 'localtime') || ' ' || substr('SunMonTueWedThuFriSat', 1 + 3 * strftime('%w', 'now', 'localtime'), 3) AS today"]);
    expect(x.sections.per_period).toHaveLength(14);
    expect(x.sections.per_period[0]).toMatchObject({ day: today, opened: 2, closed: 1, comments: 1, tickets: 2, moved_to: "in-progress 1, closed 1" });
    expect(x.sections.per_period[0].actors.split(", ").sort()).toEqual(["alice", "bob", "carol"]);
    expect(x.sections.per_period[1]).toMatchObject({ opened: 0, closed: 0, tickets: 0, actors: "" });
    expect(x.sections.closed).toMatchObject([{ id: a, title: "First", closed_as: "closed", status_now: "closed", closed_by: "bob" }]);
    expect(x.sections.opened.map((o: any) => o.id).sort()).toEqual([a, b].sort());
    expect(x.sections.by_actor.find((o: any) => o.actor === "carol")).toMatchObject({ opened: 2, claims: 1, closed: 0 });
    expect(x.layout.map((l: any) => l.section ?? l.text.split("\n")[0])).toEqual(["# test — Activity by day", "per_period", "## Closed", "closed", "## Opened", "opened", "## Who did what", "by_actor"]);
    expect(x.markdown).toBe((await tkt(r, ["report", "--template", "activity"])).out.replace(/\n$/, ""));

    const w = await ok(r, ["report", "--template", "activity", "--by", "WEEK", "--last", "2"]);
    expect(w.params[0].value).toBe("week");
    expect(w.sections.per_period).toHaveLength(2);
    expect(Object.keys(w.sections.per_period[0])[0]).toBe("week");
    expect(w.sections.per_period[0]).toMatchObject({ opened: 2, closed: 1 });

    for (const [flags, msg] of [[["--by", "month"], `--by expects day or week, got "month"`], [["--last", "x"], `--last expects a whole number, got "x"`]] as const) {
      const bad = await tkt(r, ["report", "--template", "activity", ...flags, "--json"]);
      expect(bad.code).toBe(1);
      expect(bad.errJson.error).toBe(msg);
    }
    // Weekly: closed means the status was set to a done status, not merely updated since.
    expect((await ok(r, ["report", "--template", "weekly"])).sections.closed).toMatchObject([{ id: a, closed_by: "bob" }]);
  });

  test("report: a project template adds or replaces one; an untouched copy of an old shipped one does not; values are escaped in SQL", async () => {
    const r = project();
    const dir = join(r, ".tickets", "templates");
    writeFileSync(join(dir, "c.sql"), "-- @section: rows\nSELECT id FROM tickets WHERE component = '{{component}}';\n");
    writeFileSync(join(dir, "c.md"), "{{rows}}\n");
    await newTicket(r, ["--component", "Auth"]);
    const q = await tkt(r, ["report", "--template", "c", "--component", "O'Brien"]);
    expect(q.code).toBe(0);
    expect(q.out).toContain("_None_");

    // An earlier installer's copy of weekly (compared by content) is not a customization.
    for (const ext of ["sql", "md"]) writeFileSync(join(dir, `weekly.${ext}`), readFileSync(join(import.meta.dir, "fixtures", `weekly-v1.${ext}`)));
    expect((await ok(r, ["report", "--template", "weekly"])).source).toBe("built-in");
    writeFileSync(join(dir, "weekly.md"), "# Mine\n\n{{closed}}\n");
    const mine = await ok(r, ["report", "--template", "weekly"]);
    expect(mine).toMatchObject({ source: "project", title: "Mine" });
    expect((await ok(r, ["report", "--list"])).map((x: any) => `${x.template}:${x.source}`))
      .toEqual(["activity:built-in", "summary:built-in", "weekly:project", "component:built-in", "workstreams:built-in", "c:project"]);

    writeFileSync(join(dir, "half.sql"), "-- @section: x\nSELECT 1;\n");
    const half = await tkt(r, ["report", "--template", "half"]);
    expect(half.code).toBe(1);
    expect(half.err).toContain(".tickets/templates/half.sql has no half.md");
    const none = await tkt(r, ["report", "--template", "nope"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain(`Template "nope" not found. Available: activity, summary, weekly, component, workstreams, c, half`);
    const listed = await tkt(r, ["report", "--list"]);
    expect(listed.code).toBe(0);
    expect(listed.err).toContain("half.sql has no half.md");
    expect(listed.out).not.toContain("half");
  });

  test("schema lists the snapshot tables and the configured values", async () => {
    const x = await tkt(project(), ["schema"]);
    expect(x.code).toBe(0);
    expect(x.out).toContain("CREATE TABLE events");
    expect(x.out).toContain("Blocker, Critical, Major, Minor, Trivial");
  });

  test("config validate: unparsable files and values the config no longer allows are errors; conflicts are not", async () => {
    const r = project();
    const id = await newTicket(r, ["--component", "API"]);
    expect((await tkt(r, ["config", "validate"])).out).toContain("1 ticket(s), 1 event file(s) here checked: 0 error(s)");
    writeFileSync(join(r, ".tickets", "config.yml"), CONFIG.replace("components: [Frontend, Auth, API]", "components: [Frontend, Auth]"));
    const shard = readdirSync(join(r, ".tickets")).find((d) => /^[0-9a-f]$/.test(d) && readdirSync(join(r, ".tickets", d)).includes(id))!;
    writeFileSync(join(r, ".tickets", shard, id, "20261208T000000.000Z-x-00000000.md"), "not an event\n");
    const v = await tkt(r, ["config", "validate"]);
    expect(v.code).toBe(1);
    expect(v.err).toContain(`${id}: invalid component "API"`);
    expect(v.err).toContain("20261208T000000.000Z-x-00000000.md");
  });

  test("v1 ticket files block every command but validate, which points to tkt migrate", async () => {
    const r = project();
    mkdirSync(join(r, ".tickets", "3"));
    writeFileSync(join(r, ".tickets", "3", "20260426-7a23.md"), "---\nid: 20260426-7a23\ntitle: old\n---\n");
    const l = await tkt(r, ["list"]);
    expect(l.code).toBe(1);
    expect(l.err).toContain("tkt migrate");
    expect((await tkt(r, ["config", "validate"])).err).toContain("tkt migrate");
  });
});

describe("pins", () => {
  test("pin, pins: the actor's list by default, notes, order, the snapshot table; the ticket itself is untouched", async () => {
    const r = project();
    const [a, b, c] = [await newTicket(r), await newTicket(r), await newTicket(r)];
    expect((await tkt(r, ["pins"])).out).toContain("Nothing is pinned.");
    expect(await ok(r, ["pin", a, "--note", "after the refactor"])).toEqual({ list: "tester", pinned: [a], unchanged: [] });
    expect(await ok(r, ["pin", a, b])).toEqual({ list: "tester", pinned: [b], unchanged: [a] }); // already pinned: nothing written
    expect(await ok(r, ["pin", a, "--note", "now"])).toEqual({ list: "tester", pinned: [a], unchanged: [] }); // only the note changes
    await ok(r, ["pin", c, "--to", "Payments"], { actor: "bob" });
    await ok(r, ["update", b, "--status", "closed"]);

    const lists = await ok(r, ["pins"]);
    expect(lists.map((l: any) => l.list)).toEqual(["payments", "tester"]); // most recently changed first
    expect(lists[0]).toMatchObject({ list: "payments", tickets: [{ id: c, note: "", pinned_by: "bob", done: false, ticket: { id: c, fields: { status: "open" } } }] });
    const mine = lists[1].tickets;
    expect(mine.map((p: any) => [p.id, p.done, p.note])).toEqual([[a, false, "now"], [b, true, ""]]); // not done first
    expect(mine[0].pinned_at <= mine[1].pinned_at).toBe(true); // a new note keeps the time it was pinned
    const text = (await tkt(r, ["pins", "tester"])).out;
    expect(text).toContain("tester: 2 pinned, 1 not done");
    expect(text).toMatch(/pinned \d{4}-\d\d-\d\d \d\d:\d\d by tester: now/);
    expect(await tkt(r, ["pins", "nope"])).toMatchObject({ code: 0, out: "Nothing is pinned to nope. Pin lists: payments, tester.\n" });
    expect(await ok(r, ["pins", "nope"])).toEqual([]);

    expect(await ok(r, ["query", "SELECT p.list, p.ticket_id, p.note, p.pinned_by, t.status FROM pins p JOIN tickets t ON t.id = p.ticket_id ORDER BY p.list, t.status"]))
      .toEqual([
        { list: "payments", ticket_id: c, note: "", pinned_by: "bob", status: "open" },
        { list: "tester", ticket_id: b, note: "", pinned_by: "tester", status: "closed" },
        { list: "tester", ticket_id: a, note: "now", pinned_by: "tester", status: "open" },
      ]);
    // Pins are not ticket changes: no rev, no event file, nothing to commit.
    expect((await ok(r, ["show", a])).rev).toBe(1);
    expect(await ok(r, ["log", a])).toHaveLength(1);
    expect(readFileSync(join(r, ".git", "tkt", "_tickets.pins.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);

    for (const [args, error] of [
      [["pin", "20261208-00000000"], "Ticket 20261208-00000000 not found."],
      [["pin", a, "--to", "my list"], 'Pin list name "my list" may only have'],
      [["pin"], "Usage: tkt pin <ID>..."],
      [["unpin"], "Usage: tkt unpin <ID>..."],
      [["unpin", "../x"], 'Invalid ticket id "../x"'],
    ] as const) {
      const x = await tkt(r, [...args]);
      expect(x.code).toBe(1);
      expect(x.err).toContain(error);
    }
  });

  test("unpin from every list, --from one, --done; worktrees share pins; concurrent pins all land; sync --rebuild keeps them", async () => {
    const r = project();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await newTicket(r));
    commitAll(r, "tickets");
    const wt = worktree(r, "agent-1");
    await ok(wt, ["pin", ids[0]!, "--to", "a"]);
    await ok(r, ["pin", ids[0]!, "--to", "b"]);
    expect((await ok(r, ["pins", "a"]))[0].tickets.map((p: any) => p.id)).toEqual([ids[0]]); // pinned in a worktree, seen here
    await Promise.all(ids.slice(1).map((id) => ok(r, ["pin", id, "--to", "c"])));
    expect((await ok(wt, ["pins", "c"]))[0].tickets).toHaveLength(7);
    await ok(r, ["sync", "--rebuild"]);
    expect((await ok(r, ["pins"])).map((l: any) => l.list).sort()).toEqual(["a", "b", "c"]);

    expect(await ok(r, ["unpin", ids[0]!, "--from", "a"])).toEqual({ unpinned: [{ list: "a", id: ids[0] }], not_pinned: [] });
    await ok(r, ["pin", ids[0]!, "--to", "c"]);
    expect(await ok(r, ["unpin", ids[0]!])).toEqual({ unpinned: [{ list: "b", id: ids[0] }, { list: "c", id: ids[0] }], not_pinned: [] });
    expect(await ok(r, ["unpin", ids[0]!])).toEqual({ unpinned: [], not_pinned: [ids[0]] });
    expect((await tkt(r, ["unpin", ids[0]!])).out).toBe(`${ids[0]} was not pinned\n`);

    await ok(r, ["update", ids[1]!, "--status", "closed"]);
    await ok(r, ["update", ids[2]!, "--status", "wontfix"]);
    expect((await tkt(r, ["unpin", "--done", "--from", "a"])).out).toBe("No pinned ticket is done in a.\n");
    expect((await ok(r, ["unpin", "--done"])).unpinned.map((p: any) => p.id).sort()).toEqual([ids[1], ids[2]].sort());
    expect((await ok(r, ["pins"])).map((l: any) => [l.list, l.tickets.length])).toEqual([["c", 5]]);
  }, 30_000);
});

describe("change feed", () => {
  test("changes: latest rows and a cursor; --since pages; --ticket filters; old epoch → exit 4", async () => {
    const r = project();
    const a = await newTicket(r);
    const c0 = (await ok(r, ["changes"])).cursor;
    const b = await newTicket(r);
    await ok(r, ["comment", a, "x"], { actor: "bob" });
    const page = await ok(r, ["changes", "--since", c0]);
    expect(page.rows.map((x: any) => [x.ticket, x.op, x.kind, x.branch])).toEqual([[b, "create", "add", "main"], [a, "comment", "add", "main"]]);
    expect((await ok(r, ["changes", "--since", c0, "--ticket", a])).rows.map((x: any) => x.actor)).toEqual(["bob"]);
    expect((await ok(r, ["changes", "--since", page.cursor])).rows).toEqual([]);
    await ok(r, ["sync", "--rebuild"]);
    const reset = await tkt(r, ["changes", "--since", page.cursor, "--json"]);
    expect(reset.code).toBe(4);
    expect(reset.json).toMatchObject({ reset: true, rows: [] });
  });

  test("changes --wait: returns as soon as another process writes; times out with no rows", async () => {
    const r = project();
    const id = await newTicket(r);
    const c = (await ok(r, ["changes"])).cursor;
    const t0 = Date.now();
    const idle = await ok(r, ["changes", "--since", c, "--wait", "1"]);
    expect(idle).toMatchObject({ cursor: c, rows: [] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    const waiting = tkt(r, ["changes", "--since", c, "--wait", "20", "--ticket", id, "--json"]);
    await Bun.sleep(300);
    await newTicket(r); // another ticket: keeps waiting
    await Bun.sleep(300);
    await ok(r, ["comment", id, "wake up"], { actor: "bob" });
    const got = await waiting;
    expect(got.code).toBe(0);
    expect(got.json.rows.map((x: any) => [x.ticket, x.op])).toEqual([[id, "comment"]]);
  }, 30_000);
});
