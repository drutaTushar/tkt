import { describe, expect, test } from "bun:test";
import { parse, serialize } from "../src/markdown";
import type { Ticket } from "../src/schema";

function ticket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "20260101-abcd", title: "Login broken", type: "Bug", status: "open",
    severity: "Major", priority: "P2", component: "Auth", labels: [], reporter: "alice",
    assignee: "", reproducible: true, repro_rate: 100, environment: "Dev",
    affected_version: "", date_observed: "2026-01-01", screenshot: "", logfile: "",
    description: "", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    rev: 1, extra: {}, comments: [], ...over,
  };
}

/** Write → read → write must be a fixed point, and the read must give back the input. */
function roundTrip(t: Ticket): Ticket {
  const s1 = serialize(t);
  const back = parse(s1);
  expect(serialize(back)).toBe(s1);
  expect(back.warnings).toBeUndefined();
  return back;
}

describe("round-trip", () => {
  test("description containing --- and comment-like lines survives repeated writes", () => {
    const description = [
      "## Plan", "step 1", "", "---", "", "## Notes", "text after a horizontal rule",
      "---", "### Comment — mallory — 2026-01-01T00:00:00.000Z", "", "not a real comment",
      "\\### Comment — already escaped", "***",
    ].join("\n");
    let t = ticket({ description, comments: [{ author: "bob", body: "c1\n---\nmore", created_at: "2026-01-02T00:00:00.000Z" }] });
    for (let i = 0; i < 5; i++) t = roundTrip(t);
    expect(t.description).toBe(description);
    expect(t.comments).toEqual([{ author: "bob", body: "c1\n---\nmore", created_at: "2026-01-02T00:00:00.000Z" }]);
  });

  test("description ending in --- followed by comments", () => {
    const t = roundTrip(ticket({ description: "a\n\n---", comments: [{ author: "x", body: "---", created_at: "2026-01-02T00:00:00.000Z" }, { author: "y", body: "z", created_at: "2026-01-03T00:00:00.000Z" }] }));
    expect(t.description).toBe("a\n\n---");
    expect(t.comments.map((c) => c.body)).toEqual(["---", "z"]);
  });

  test("titles and values with YAML-significant characters do not accumulate quotes", () => {
    const values = [
      "Login: broken", 'He said "hi"', "back\\slash", "C:\\new\\temp", "tab\there", "line1\nline2",
      "# not a comment", "- dash", "? q", "true", "null", "2.10", "1e3", "2026-01-01", "  padded  ",
      "emoji 🚀 ünïcödé", "pipe | char", "'single'", "50% off", "a, b", "[x]", "{y}", "trailing:",
      "\u2028sep", "",
    ];
    for (const v of values) {
      let t = ticket({ title: v, affected_version: v, assignee: v, extra: { custom: v } });
      for (let i = 0; i < 3; i++) t = roundTrip(t);
      expect(t.title).toBe(v);
      expect(t.affected_version).toBe(v);
      expect(t.assignee).toBe(v);
      expect(t.extra.custom).toBe(v);
    }
  });

  test("labels with commas and quotes", () => {
    const t = roundTrip(ticket({ labels: ["a,b", 'q"t', "plain", "true"] }));
    expect(t.labels).toEqual(["a,b", 'q"t', "plain", "true"]);
  });

  test("unknown frontmatter keys are preserved in order", () => {
    const raw = serialize(ticket()).replace("rev: 1\n", "rev: 1\nparent: 20251231-ffff\ndeps: [a, b]\nmeta: {k: v}\n");
    const t = parse(raw);
    expect(t.extra).toEqual({ parent: "20251231-ffff", deps: ["a", "b"], meta: { k: "v" } });
    expect(serialize(t)).toContain("parent: 20251231-ffff\ndeps: [a, b]\nmeta: {k: v}\n---");
    roundTrip(t);
  });

  test("comment author with odd characters", () => {
    const t = roundTrip(ticket({ comments: [{ author: "agent — 7", body: "b", created_at: "2026-01-02T00:00:00.000Z" }] }));
    expect(t.comments[0]!.author).toBe("agent — 7");
  });

  test("CRLF and BOM input", () => {
    const s = "\ufeff" + serialize(ticket({ description: "x\ny" })).replace(/\n/g, "\r\n");
    expect(parse(s).description).toBe("x\ny");
  });

  test("fuzz: random text in every free-text slot", () => {
    const alphabet = ["-", "-", "-", "#", ":", " ", "\n", "\n", "\\", '"', "'", "*", "|", "a", "b", "—", "### Comment — ", "---", "\t", "[", "]", ",", "`"];
    let seed = 42;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const text = () => Array.from({ length: rnd(40) }, () => alphabet[rnd(alphabet.length)]).join("");
    for (let i = 0; i < 500; i++) {
      const t = ticket({
        title: text(), affected_version: text(), labels: [text(), text()].filter((l) => l.trim()),
        description: text(),
        comments: Array.from({ length: rnd(3) }, () => ({ author: "u", body: text(), created_at: "2026-01-02T00:00:00.000Z" })),
      });
      const back = parse(serialize(t));
      expect(serialize(back)).toBe(serialize(t));
      expect(back.title).toBe(t.title);
      expect(back.affected_version).toBe(t.affected_version);
      expect(back.comments.length).toBe(t.comments.length);
    }
  });
});

describe("legacy files", () => {
  test("old quote-accumulated, invalid-YAML value is repaired and flagged", () => {
    const legacy = [
      "---", "id: 20260426-8497", "title: Login button unresponsive", "type: Bug", "status: in-progress",
      "severity: Critical", "priority: P1", "component: Auth", "labels: [mobile, regression]",
      "reporter: tushar", "assignee: tushar", "reproducible: true", "repro_rate: 100", "environment: Dev",
      'affected_version: "\\"\\\\"\\\\"\\""', "date_observed: 2026-04-26", "screenshot: ", "logfile: ",
      "created_at: 2026-04-26T19:15:35.219Z", "updated_at: 2026-04-26T19:16:00.114Z", "---", "", "", "",
      "---", "### Comment — tushar — 2026-04-26T19:16:00.114Z", "", "Reproduced on Chrome Android too", "",
    ].join("\n");
    const t = parse(legacy);
    expect(t.affected_version).toBe("");
    expect(t.labels).toEqual(["mobile", "regression"]);
    expect(t.rev).toBe(0);
    expect(t.comments).toHaveLength(1);
    expect(t.warnings?.length).toBeGreaterThan(0);
    expect(parse(serialize(t)).warnings).toBeUndefined(); // clean after one rewrite
  });

  test("files written by the old serializer are byte-identical after rewrite (no diff churn)", () => {
    const old = [
      "---", "id: 20260426-7a23", "title: testing newline again", "type: Bug", "status: open",
      "severity: Major", "priority: P2", "component: Frontend", "labels: []", "reporter: tushar",
      "assignee: ", "reproducible: true", "repro_rate: 100", "environment: Dev", 'affected_version: ""',
      "date_observed: 2026-04-26", "screenshot: ", "logfile: ", "created_at: 2026-04-26T19:54:49.759Z",
      "updated_at: 2026-04-26T19:54:49.759Z", "---", "", "## Steps", "1. X", "",
    ].join("\n");
    // Only difference allowed: the new rev line.
    expect(serialize(parse(old))).toBe(old.replace("---\n\n## Steps", "rev: 0\n---\n\n## Steps"));
  });
});
