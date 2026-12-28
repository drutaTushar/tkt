import { describe, expect, test } from "bun:test";
import type { LedgerEvent } from "../src/ledger/event";
import { fold } from "../src/ledger/fold";
import { checkSchema, foldState } from "../src/ws";

// The workstream state fold (docs/workstreams-design.md §6.4): JSON merge
// patches whose leaves are registers.

let clock = 0;
function ev(actor: string, parents: LedgerEvent[], patch: unknown): LedgerEvent {
  clock += 1000;
  const d = new Date(Date.UTC(2026, 11, 28, 10, 0, 0) + clock);
  const ts = d.toISOString().replace(/[-:]/g, "").replace(/(\d{8}T\d{6})\.(\d{3})Z/, "$1.$2Z");
  const id = `${ts}-${actor}-${(clock & 0xffffffff).toString(16).padStart(8, "0")}`;
  return { id, stream: "s.x", ts, actor, op: "update", parents: parents.map((p) => p.id), set: {}, add: {}, remove: {}, body: JSON.stringify(patch) };
}
const ordered = (evs: LedgerEvent[]) => fold("s.x", evs).events;

describe("workstream state fold", () => {
  test("a line of patches: objects merge, arrays and values replace, null deletes, keys keep their first order", () => {
    const a = ev("a", [], { title: "T", status: "design", phases: { p1: { name: "One", status: "todo" } }, next: ["x", "y"], design: { open: ["q"] } });
    const b = ev("a", [a], { status: "testing", phases: { p1: { status: "done" }, p2: { name: "Two" } }, next: ["z"], design: null });
    const s = foldState(ordered([a, b]));
    expect(s.state).toEqual({ title: "T", status: "testing", phases: { p1: { name: "One", status: "done" }, p2: { name: "Two" } }, next: ["z"] });
    expect(Object.keys(s.state)).toEqual(["title", "status", "phases", "next"]);
    expect(s.conflicts).toEqual([]);
    expect(s.sections.status!.event).toBe(b.id);
    expect(s.sections.title!.event).toBe(a.id);
  });

  test("concurrent edits of different leaves merge; of one leaf conflict; a later write resolves it", () => {
    const a = ev("a", [], { title: "T", phases: { p1: { status: "todo" }, p2: { status: "todo" } } });
    const b = ev("b", [a], { phases: { p1: { status: "done" } } });
    const c = ev("c", [a], { phases: { p2: { status: "done" } } });
    expect(foldState(ordered([a, b, c])).state.phases).toEqual({ p1: { status: "done" }, p2: { status: "done" } });
    expect(foldState(ordered([a, b, c])).conflicts).toEqual([]);

    const d = ev("d", [a], { phases: { p1: { status: "testing" } } });
    const s = foldState(ordered([a, b, d]));
    expect(s.conflicts.map((x) => x.path)).toEqual(["phases.p1.status"]);
    expect(s.conflicts[0]!.values.map((v) => v.value)).toEqual(["testing", "done"]); // latest first
    expect((s.state.phases as any).p1.status).toBe("testing");

    const e = ev("a", [b, d], { phases: { p1: { status: "done" } } });
    const r = foldState(ordered([a, b, d, e]));
    expect(r.conflicts).toEqual([]);
    expect((r.state.phases as any).p1.status).toBe("done");
  });

  test("a delete never conflicts: a concurrent write below it, which it did not see, survives", () => {
    const a = ev("a", [], { title: "T", design: { open: ["q"], doc: "d.md" } });
    const b = ev("b", [a], { design: null });
    const c = ev("c", [a], { design: { doc: "e.md" } });
    const s = foldState(ordered([a, b, c]));
    expect(s.state.design).toEqual({ doc: "e.md" });
    expect(s.conflicts).toEqual([]);
    const d = ev("a", [b, c], { design: null });
    expect("design" in foldState(ordered([a, b, c, d])).state).toBe(false);
  });

  test("a value against a concurrent object at the same path is a conflict", () => {
    const a = ev("a", [], { title: "T" });
    const b = ev("b", [a], { tests: "none yet" });
    const c = ev("c", [a], { tests: { unit: "84%" } });
    const s = foldState(ordered([a, b, c]));
    expect(s.conflicts.map((x) => x.path)).toEqual(["tests"]);
    const d = ev("a", [b, c], { tests: { unit: "85%" } });
    const r = foldState(ordered([a, b, c, d]));
    expect(r.state.tests).toEqual({ unit: "85%" });
    expect(r.conflicts).toEqual([]);
  });

  test("an object replaces a scalar, and a scalar an object, for the writer that saw it", () => {
    const a = ev("a", [], { title: "T", design: "later" });
    const b = ev("a", [a], { design: { doc: "d.md" } });
    expect(foldState(ordered([a, b])).state.design).toEqual({ doc: "d.md" });
    const c = ev("a", [b], { design: "dropped" });
    expect(foldState(ordered([a, b, c])).state.design).toBe("dropped");
  });

  test("bad bodies are warnings, not failures", () => {
    const a = ev("a", [], { title: "T" });
    const b = { ...ev("a", [a], {}), body: "not json" };
    const s = foldState(ordered([a, b]));
    expect(s.state).toEqual({ title: "T" });
    expect(s.warnings.length).toBe(1);
  });

  test("property: the state depends only on which events are present", () => {
    const keys = ["a", "b", "c"];
    const val = (r: () => number): unknown => {
      const x = r();
      return x < 0.15 ? null : x < 0.3 ? [Math.floor(r() * 3)] : x < 0.6 ? { [keys[Math.floor(r() * 3)]!]: Math.floor(r() * 3) } : `v${Math.floor(r() * 4)}`;
    };
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let round = 0; round < 60; round++) {
      const evs: LedgerEvent[] = [ev("r", [], { title: "T" })];
      for (let i = 0; i < 12; i++) {
        const parents = evs.filter(() => rnd() < 0.3);
        const patch: Record<string, unknown> = {};
        for (const k of keys) if (rnd() < 0.5) patch[k] = val(rnd);
        evs.push(ev(`w${i % 3}`, parents.length ? parents : [evs[evs.length - 1]!], patch));
      }
      const want = JSON.stringify(foldState(ordered(evs)));
      for (let s = 0; s < 4; s++) {
        const shuffled = [...evs, ...evs.slice(0, 3)].sort(() => rnd() - 0.5); // any order, with duplicates
        expect(JSON.stringify(foldState(ordered(shuffled)))).toBe(want);
      }
    }
  });
});

describe("shape checks (a JSON Schema subset)", () => {
  const schema = {
    required: ["goal", "phases"],
    properties: {
      goal: { type: "string", maxLength: 10 },
      phases: { type: "object", additionalProperties: { type: "object", required: ["status"], properties: { status: { enum: ["todo", "done"] } } } },
      next: { type: "array", items: { type: "string" }, maxItems: 2 },
    },
  };
  test("required, types, enums, sizes, nested additionalProperties; unlisted keys stay free", () => {
    expect(checkSchema(schema, { goal: "g", phases: { p1: { status: "done" } }, extra: { anything: 1 } }, "")).toEqual([]);
    expect(checkSchema(schema, { goal: "a very long goal", phases: { p1: { status: "nope" }, p2: {} }, next: ["a", "b", 3] }, "")).toEqual([
      "goal: at most 10 characters (it has 16)",
      'phases.p1.status: must be one of "todo", "done", not "nope"',
      "phases.p2.status: is missing",
      "next: at most 2 items (it has 3)",
      "next[2]: must be string, not a number",
    ]);
    expect(checkSchema(schema, {}, "")).toEqual(["goal: is missing", "phases: is missing"]);
  });
  test("if/then: rules that depend on the phase", () => {
    const s = { if: { properties: { status: { const: "testing" } }, required: ["status"] }, then: { required: ["tests"] } };
    expect(checkSchema(s, { status: "design" }, "")).toEqual([]);
    expect(checkSchema(s, { status: "testing" }, "")).toEqual(["tests: is missing"]);
  });
});
