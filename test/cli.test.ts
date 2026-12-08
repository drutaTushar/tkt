import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parse } from "../src/markdown";
import { parseYadOutput } from "../src/commands/new";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const dirs: string[] = [];
let repo = "";

const CONFIG = `project: {name: test, repo: o/r}
team: [alice]
components: [Frontend, Auth, API]
labels: [regression, mobile]
environments: [Production, Dev]
severities: [Blocker, Critical, Major, Minor, Trivial]
priorities: [P0, P1, P2, P3]
types: [Bug, UX, Feature, Task]
statuses: [open, in-progress, review, closed, wontfix]
defaults: {severity: Major, priority: P2, environment: Dev, type: Feature}
`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "tkt-test-"));
  dirs.push(repo);
  mkdirSync(join(repo, ".tickets", "templates"), { recursive: true });
  writeFileSync(join(repo, ".tickets", "config.yml"), CONFIG);
});
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function spawn(args: string[], opts: { actor?: string; stdin?: string } = {}) {
  return Bun.spawn([process.execPath, CLI, ...args], {
    cwd: repo,
    env: { ...process.env, TKT_ACTOR: opts.actor ?? "tester" },
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function tkt(args: string[], opts: { actor?: string; stdin?: string } = {}) {
  const p = spawn(args, opts);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

async function newTicket(extra: string[] = []): Promise<string> {
  const r = await tkt(["new", "bug", "--title", "T", ...extra]);
  expect(r.code).toBe(0);
  return r.out.match(/Created (\S+):/)![1]!;
}

function ticketFile(id: string): string {
  for (let s = 0; s < 10; s++) {
    const p = join(repo, ".tickets", String(s), `${id}.md`);
    if (existsSync(p)) return p;
  }
  throw new Error(`no file for ${id}`);
}
const readTicket = (id: string) => parse(readFileSync(ticketFile(id), "utf8"));

describe("single writer", () => {
  test("positional type is honored in flag mode; enums are canonicalized", async () => {
    const id = await newTicket(["--severity", "critical", "--component", "auth", "--labels", "Regression"]);
    const t = readTicket(id);
    expect(t.type).toBe("Bug");          // was silently the config default before
    expect(t.severity).toBe("Critical");
    expect(t.component).toBe("Auth");
    expect(t.labels).toEqual(["regression"]);
    expect(t.rev).toBe(1);
    expect(t.reporter).toBe("tester");   // TKT_ACTOR

    const ux = await tkt(["new", "--type", "ux", "--title", "x"]);
    expect(ux.code).toBe(0);
    expect(readTicket(ux.out.match(/Created (\S+):/)![1]!).type).toBe("UX"); // capitalize() made "Ux"
  });

  test("invalid values and unknown flags are rejected", async () => {
    expect((await tkt(["new", "bug", "--title", "x", "--component", "Nope"])).code).toBe(1);
    expect((await tkt(["new", "bug", "--title", "x", "--sevrity", "Major"])).err).toContain("Unknown flag --sevrity");
    expect((await tkt(["new", "bug", "--title", "x", "--labels", "made-up"])).code).toBe(1);
  });

  test("--json reads stdin (was creating an empty ticket)", async () => {
    const r = await tkt(["new", "bug", "--json"], { stdin: JSON.stringify({ title: "From JSON", description: "a\n---\nb" }) });
    expect(r.code).toBe(0);
    const t = readTicket(r.out.match(/Created (\S+):/)![1]!);
    expect(t.title).toBe("From JSON");
    expect(t.description).toBe("a\n---\nb");
  });

  test("update keeps description with --- intact", async () => {
    const r = await tkt(["new", "bug", "--json"], { stdin: JSON.stringify({ title: "x", description: "keep\n\n---\n\nall of this" }) });
    const id = r.out.match(/Created (\S+):/)![1]!;
    for (let i = 0; i < 3; i++) expect((await tkt(["comment", id, `c${i}`])).code).toBe(0);
    expect((await tkt(["update", id, "--title", "Login: broken"])).code).toBe(0);
    const t = readTicket(id);
    expect(t.description).toBe("keep\n\n---\n\nall of this");
    expect(t.title).toBe("Login: broken");
    expect(t.comments.map((c) => c.body)).toEqual(["c0", "c1", "c2"]);
    expect(t.rev).toBe(5);
  });

  test("config validate scans shard directories", async () => {
    await newTicket();
    const r = await tkt(["config", "validate"]);
    expect(r.out).toContain("1 ticket(s) checked");
  });

  test("report escapes quotes in flag values", async () => {
    writeFileSync(join(repo, ".tickets/templates/c.sql"), "-- @section: rows\nSELECT id FROM tickets WHERE component = '{{component}}';\n");
    writeFileSync(join(repo, ".tickets/templates/c.md"), "{{rows}}\n");
    await newTicket();
    const r = await tkt(["report", "--template", "c", "--component", "O'Brien"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("_None_");
  });

  test("query is read-only", async () => {
    await newTicket();
    const r = await tkt(["query", "DELETE FROM tickets"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("readonly");
  });

  test("yad output: | in fields, quotes, escaped newlines and backslashes", () => {
    const fields = ["A | B", "alice", "Auth", "Major", "P2", "Bug", "Dev", "1.0", "2026-01-01", "", "", "TRUE", "100", "", "", "line1\\nC:\\\\new\\ttab"];
    const quoted = fields.map((f) => `'${f.replace(/'/g, `'\\''`)}'`).join(" ") + " ";
    const out = parseYadOutput(quoted.replace("'A | B'", `'A | B '\\''q'\\'''`));
    expect(out.title).toBe("A | B 'q'");
    expect(out.reporter).toBe("alice");
    expect(out.assignee).toBe("");
    expect(out.description).toBe("line1\nC:\\new\ttab");
  });
});

describe("concurrency", () => {
  test("20 concurrent commenters: no lost updates, rev counts every write", async () => {
    const id = await newTicket();
    const procs = Array.from({ length: 20 }, (_, i) => spawn(["comment", id, `comment ${i}`], { actor: `agent${i}` }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.every((c) => c === 0)).toBe(true);

    const t = readTicket(id);
    expect(t.comments).toHaveLength(20);
    expect(new Set(t.comments.map((c) => c.body)).size).toBe(20);
    expect(t.rev).toBe(21);

    const q = JSON.parse((await tkt(["query", "SELECT COUNT(*) AS n FROM comments", "--json"])).out);
    expect(q[0].n).toBe(20);
  }, 30_000);

  test("claim race: exactly one of 10 agents wins --if status=open,assignee=", async () => {
    const id = await newTicket();
    const procs = Array.from({ length: 10 }, (_, i) =>
      spawn(["update", id, "--status", "in-progress", "--assignee", `agent${i}`, "--if", "status=open,assignee="], { actor: `agent${i}` }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.filter((c) => c === 0)).toHaveLength(1);
    expect(codes.filter((c) => c === 3)).toHaveLength(9);
    const t = readTicket(id);
    expect(t.status).toBe("in-progress");
    expect(t.rev).toBe(2);
  }, 30_000);

  test("readers never see a partial file while writers run", async () => {
    const big = "x".repeat(200_000);
    const r = await tkt(["new", "bug", "--json"], { stdin: JSON.stringify({ title: "big", description: big }) });
    const id = r.out.match(/Created (\S+):/)![1]!;
    const path = ticketFile(id);
    const writers = Array.from({ length: 8 }, (_, i) => spawn(["comment", id, `w${i}`]));
    let reads = 0;
    let done = false;
    Promise.all(writers.map((p) => p.exited)).then(() => { done = true; });
    while (!done) {
      const t = parse(readFileSync(path, "utf8")); // throws on a torn read
      expect(t.description).toBe(big);
      reads++;
      await Bun.sleep(0);
    }
    expect(reads).toBeGreaterThan(0);
    expect(readTicket(id).comments).toHaveLength(8);
    expect(readdirSync(join(path, "..")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  }, 30_000);

  test("50 concurrent creates get 50 distinct tickets", async () => {
    const procs = Array.from({ length: 50 }, (_, i) => spawn(["new", "task", "--title", `t${i}`]));
    expect((await Promise.all(procs.map((p) => p.exited))).every((c) => c === 0)).toBe(true);
    const rows = JSON.parse((await tkt(["list", "--json"])).out);
    expect(rows).toHaveLength(50);
    expect(new Set(rows.map((r: any) => r.title)).size).toBe(50);
  }, 60_000);

  test("cold start: concurrent first commands on a repo without tickets.db", async () => {
    await newTicket();
    for (const f of ["tickets.db", "tickets.db-wal", "tickets.db-shm"]) rmSync(join(repo, ".tickets", f), { force: true });
    const procs = Array.from({ length: 10 }, () => spawn(["list", "--json"]));
    const outs = await Promise.all(procs.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));
    for (const o of outs) {
      expect(o.code).toBe(0);
      expect(JSON.parse(o.out)).toHaveLength(1);
    }
  }, 30_000);
});

describe("conditional writes and change feed", () => {
  test("--if-rev: stale write is rejected with what changed", async () => {
    const id = await newTicket();
    expect((await tkt(["update", id, "--status", "review", "--if-rev", "1"], { actor: "a1" })).code).toBe(0);
    expect((await tkt(["comment", id, "looks good"], { actor: "a2" })).code).toBe(0);

    const stale = await tkt(["update", id, "--status", "closed", "--if-rev", "1"], { actor: "a3" });
    expect(stale.code).toBe(3);
    expect(stale.err).toContain("is at rev 3, you expected rev 1");
    expect(stale.err).toContain('status: "open" → "review"');
    expect(stale.err).toContain("looks good");
    expect(readTicket(id).status).toBe("review");
  });

  test("--description requires --if-rev", async () => {
    const id = await newTicket();
    expect((await tkt(["update", id, "--description", "new"])).code).toBe(1);
    expect((await tkt(["update", id, "--description", "new\n---\nbody", "--if-rev", "1"])).code).toBe(0);
    expect(readTicket(id).description).toBe("new\n---\nbody");
  });

  test("index self-heals after out-of-band edits and deletions", async () => {
    const id = await newTicket();
    const path = ticketFile(id);
    writeFileSync(path, readFileSync(path, "utf8").replace("status: open", "status: closed"));
    let rows = JSON.parse((await tkt(["list", "--json"])).out);
    expect(rows[0].status).toBe("closed");

    rmSync(path);
    rows = JSON.parse((await tkt(["list", "--json"])).out);
    expect(rows).toHaveLength(0);
  });

  test("changes: cursor, incremental reads, reset after rebuild", async () => {
    const start = await tkt(["changes"]);
    const cursor0 = start.out.match(/cursor: (\S+)/)![1]!;
    const id = await newTicket();
    await tkt(["comment", id, "hello"], { actor: "a9" });

    const c1 = JSON.parse((await tkt(["changes", "--since", cursor0, "--json"])).out);
    expect(c1.events.map((e: any) => e.op)).toEqual(["create", "comment"]);
    expect(c1.events[1].actor).toBe("a9");

    const c2 = JSON.parse((await tkt(["changes", "--since", c1.cursor, "--json"])).out);
    expect(c2.events).toEqual([]);

    rmSync(join(repo, ".tickets", "tickets.db"));
    for (const f of ["tickets.db-wal", "tickets.db-shm"]) rmSync(join(repo, ".tickets", f), { force: true });
    const reset = await tkt(["changes", "--since", c1.cursor]);
    expect(reset.code).toBe(4);
  });
});
