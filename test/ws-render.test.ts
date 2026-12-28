// The heuristics that draw a workstream's free-form state on the web page (web/ws-render.ts).
import { describe, expect, test } from "bun:test";
import { collectionOf, failingIn, kindHue, orderSections, passFailOf, phaseTones, placeOf, previewOf, roleOf, toneOf } from "../web/ws-render";

describe("ws-render heuristics", () => {
  test("status words: built-in vocabulary, the config's done statuses, the shape's own words first", () => {
    expect(["done", "In progress", "in_progress", "blocked", "dropped", "todo", "paused"].map((w) => toneOf(w))).toEqual(["ok", "run", "run", "bad", "off", "todo", "warn"]);
    expect(toneOf("Refresh tokens")).toBeNull(); // not a status word
    expect(toneOf("verified-ish")).toBeNull();
    expect(toneOf(3)).toBeNull();
    expect(toneOf("wontfix", ["wontfix"])).toBe("ok"); // the config's workflow.done counts as done
    expect(toneOf("shipped-to-qa", [], { "shipped-to-qa": "active" })).toBe("run");
    expect(toneOf("done", [], { done: "failed" })).toBe("bad"); // the shape wins
  });

  test("test results: objects, text, and x/y only inside a tests section", () => {
    expect(passFailOf({ suite: "e2e", passed: 41, failed: 2 })).toEqual({ passed: 41, failed: 2, total: 43 });
    expect(passFailOf({ passed: 12 })).toEqual({ passed: 12, failed: 0, total: null });
    expect(passFailOf("176 pass, 0 fail")).toEqual({ passed: 176, failed: 0, total: 176 });
    expect(passFailOf("41 of 43 pass")).toEqual({ passed: 41, failed: 2, total: 43 }); // not "43 pass"
    expect(passFailOf("3 tests failing")).toEqual({ passed: null, failed: 3, total: null });
    expect(passFailOf("41/43 on staging")).toBeNull();
    expect(passFailOf("41/43 on staging", true)).toEqual({ passed: 41, failed: 2, total: 43 });
    expect(passFailOf("phase 2 of 3")).toBeNull();
    expect(failingIn({ e2e: { suite: "e2e", last: "41/43 on staging" }, unit: { passed: 9, failed: 0 }, lint: { notes: "clean" } })).toEqual({ failing: 2, suites: 2 });
  });

  test("sets of like objects: headline and status keys guessed, or named by the shape", () => {
    const phases = { p1: { name: "Login", status: "done" }, p2: { name: "SSO", status: "testing", after: ["p1"] } };
    expect(collectionOf(phases)).toMatchObject({ keyed: true, cols: ["name", "status", "after"], title: "name", status: "status" });
    expect(collectionOf([{ decision: "cookie", why: "XSS" }])).toMatchObject({ keyed: false, title: "decision", status: null });
    expect(collectionOf({ a: { label: "x", phase: "done" } })).toMatchObject({ title: "label", status: "phase" }); // status by its values
    expect(collectionOf({ a: { label: "x", owner: "dana", stage: "done" } }, { title: "owner", status: "stage" })).toMatchObject({ title: "owner", status: "stage" });
    expect(collectionOf({ a: { x: 1 } }, { title: "missing" })!.title).toBeNull(); // a hint naming no key is ignored
    expect(collectionOf({ a: "done", b: { x: 1 } })).toBeNull();
    expect(collectionOf([])).toBeNull();
    expect(phaseTones(phases, (x) => toneOf(x))).toEqual(["ok", "run"]);
  });

  test("a section's role and column: from its key, its form, or the shape's view and place", () => {
    expect(["phases", "tests", "decisions", "next", "blockers", "questions", "docs", "goal", "notes"].map((k) => roleOf(k, null))).toEqual(
      ["phases", "tests", "decisions", "next", "risks", "questions", "docs", "goal", "other"]);
    expect(roleOf("milestones-ish", { a: { name: "x", status: "done" } })).toBe("phases"); // any set of items with a status
    expect(roleOf("work_items", [], { view: "steps" })).toBe("phases");
    expect(roleOf("todo_list", [], { view: "checklist" })).toBe("next");
    expect(roleOf("reading", [], { view: "links" })).toBe("docs");
    expect([placeOf("next"), placeOf("phases"), placeOf("next", { place: "main" }), placeOf("other", { place: "side" })]).toEqual(["side", "main", "main", "side"]);
  });

  test("order: the shape's listed sections first, in its order; the rest as written", () => {
    const s: [string, number][] = [["goal", 1], ["next", 2], ["extra", 3], ["phases", 4]];
    expect(orderSections(s, { sections: { phases: {}, next: {} } }).map(([k]) => k)).toEqual(["phases", "next", "goal", "extra"]);
    expect(orderSections(s).map(([k]) => k)).toEqual(["goal", "next", "extra", "phases"]);
  });

  test("journal: a stable colour per kind, the shape's choice first; a preview line", () => {
    expect([kindHue("step"), kindHue("decision"), kindHue("Test-Run"), kindHue("finding")]).toEqual([0, 1, 2, 3]);
    expect(kindHue("my-own-kind")).toBe(kindHue("my-own-kind"));
    expect(kindHue("my-own-kind")).toBeGreaterThanOrEqual(0);
    expect(kindHue("step", { step: "pink" })).toBe(7);
    expect(previewOf({ title: "t", kind: "step", what: "did it" })).toBe("did it");
    expect(previewOf({ title: "t", other: "a longer free-form text here" })).toBe("a longer free-form text here");
    expect(previewOf({ title: "t", n: 3 })).toBe("");
  });
});
