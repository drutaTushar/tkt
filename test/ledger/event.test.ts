import { describe, expect, test } from "bun:test";
import {
  EVENT_ID_RE, actorSlug, msFromTs, newEventId, newStreamId, parseEvent, serializeEvent, shardOf,
  tsFromMs, validateDraft, type LedgerEvent,
} from "../../src/ledger/event";

const base = (over: Partial<LedgerEvent> = {}): LedgerEvent => {
  const ts = tsFromMs(Date.UTC(2026, 11, 8, 6, 14, 55, 880));
  const id = `${ts}-agent2-0a1b2c3d`;
  return { id, stream: "20261208-4f2a91c3", ts, actor: "agent2", op: "update", parents: [], set: {}, add: {}, remove: {}, body: "", ...over };
};

const roundTrip = (e: LedgerEvent) => parseEvent(serializeEvent(e), e.stream, e.id);

describe("event file format", () => {
  test("timestamps are compact, sortable, reversible", () => {
    const ms = Date.UTC(2026, 11, 8, 6, 14, 55, 880);
    expect(tsFromMs(ms)).toBe("20261208T061455.880Z");
    expect(msFromTs(tsFromMs(ms))).toBe(ms);
    const a = tsFromMs(ms), b = tsFromMs(ms + 1), c = tsFromMs(ms + 86_400_000);
    expect([c, b, a].sort()).toEqual([a, b, c]);
  });

  test("event ids: <ts>-<actor slug>-<8 hex>; slugs are file-name safe", () => {
    const id = newEventId("20261208T061455.880Z", "Agent 7 / Ünïcode:");
    expect(id).toMatch(EVENT_ID_RE);
    expect(actorSlug("../../etc")).toBe("etc");
    expect(actorSlug("")).toBe("anon");
    expect(newStreamId(Date.UTC(2026, 11, 8))).toMatch(/^20261208-[0-9a-f]{8}$/);
    expect(shardOf("20261208-4f2a91c3")).toMatch(/^[0-9a-f]$/);
    expect(shardOf("20261208-4f2a91c3")).toBe(shardOf("20261208-4f2a91c3"));
  });

  test("a typical event is readable YAML + markdown", () => {
    const e = base({
      parents: ["20261208T061002.017Z-agent1-03bd5c2e"],
      set: { status: "in-progress", assignee: "agent2" },
      add: { labels: ["ui"] }, remove: { labels: ["mobile"] },
      body: "Taking this; repro confirmed on Safari 17.",
    });
    expect(serializeEvent(e)).toBe(
      `---
op: update
actor: agent2
parents: [20261208T061002.017Z-agent1-03bd5c2e]
set:
  status: in-progress
  assignee: agent2
add:
  labels: [ui]
remove:
  labels: [mobile]
---

Taking this; repro confirmed on Safari 17.
`);
    expect(roundTrip(e)).toEqual(e);
  });

  test("hostile values round-trip exactly", () => {
    const nasty = [
      "", " lead", "trail ", "a: b", "#x", "- item", "? q", "true", "No", "null", "~", "1.10", "0x1f", "2026-12-08",
      'he said "hi"', "back\\slash", "multi\nline\ttab", "---", "{a: 1}", "[x]", "a,b", "\u2028sep", "ünï 🎫", "\x07bell", "\ud83c lone surrogate",
    ];
    for (const v of nasty) {
      const e = base({ set: { title: v }, add: { labels: [v || "x"] }, body: "body" });
      expect(roundTrip(e)).toEqual(e);
    }
  });

  test("bodies may contain frontmatter-like and markdown content", () => {
    const body = "---\nop: fake\n---\n\n### Comment — x — y\n\n```\ncode\n```";
    const e = base({ op: "comment", body });
    expect(roundTrip(e).body).toBe(body);
    expect(roundTrip(base({ bodyIs: "description", body: "new text" })).bodyIs).toBe("description");
  });

  test("fuzz: random events round-trip", () => {
    const chars = "ab :#-\"'\\\n\t,[]{}|>&*!%@`?~0123456789.ü🎫\u2028";
    const cps = Array.from(chars); // code points, not UTF-16 units
    const rnd = (n: number) => Array.from({ length: Math.floor(Math.random() * n) }, () => cps[Math.floor(Math.random() * cps.length)]).join("");
    for (let i = 0; i < 500; i++) {
      const e = base({
        op: rnd(6).trim() || "op",
        actor: rnd(10),
        set: { f1: rnd(20), f2: rnd(5) },
        add: { tags: [rnd(8) || "t"] },
        body: rnd(60),
      });
      const back = roundTrip(e);
      expect(back.set).toEqual(e.set);
      expect(back.add).toEqual(e.add);
      expect(back.actor).toEqual(e.actor);
      expect(back.op).toEqual(e.op);
      expect(back.body).toEqual(e.body.replace(/^(?:[ \t]*\n)+/, "").trimEnd().replace(/\r\n?/g, "\n"));
    }
  });

  test("malformed files are rejected, not misread", () => {
    const id = base().id;
    expect(() => parseEvent("no frontmatter", "s", id)).toThrow();
    expect(() => parseEvent("---\nactor: x\n---\n", "s", id)).toThrow(/op/);
    expect(() => parseEvent("---\nop: x\nparents: [nonsense]\n---\n", "s", id)).toThrow(/parents/);
    expect(() => parseEvent("---\nop: x\nset: [a]\n---\n", "s", id)).toThrow(/mapping/);
    expect(() => parseEvent("---\nop: x\n---\n", "s", "not-an-id")).toThrow(/file name/);
    // CRLF and BOM (editors on Windows) are tolerated
    expect(parseEvent("\ufeff---\r\nop: x\r\nset:\r\n  a: b\r\n---\r\n\r\nhi\r\n", "s", id).set).toEqual({ a: "b" });
  });

  test("drafts are validated before anything is written", () => {
    expect(() => validateDraft({ op: "" })).toThrow();
    expect(() => validateDraft({ op: "x", set: { "bad key": "v" } })).toThrow();
    expect(() => validateDraft({ op: "x", add: { l: ["a"] }, remove: { l: ["a"] } })).toThrow(/both/);
    expect(() => validateDraft({ op: "x", set: { description: "a" }, bodyIs: "description" })).toThrow(/twice/);
  });
});
