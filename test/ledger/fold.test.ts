import { describe, expect, test } from "bun:test";
import { tsFromMs, type LedgerEvent } from "../../src/ledger/event";
import { fold } from "../../src/ledger/fold";

const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);
let counter = 0;

/** Event with a fresh id whose timestamp follows its parents (as writers guarantee). */
function ev(parents: LedgerEvent[], over: Partial<LedgerEvent> = {}, actor = "a"): LedgerEvent {
  const n = ++counter;
  const ts = tsFromMs(T0 + n * 1000);
  return {
    id: `${ts}-${actor}-${n.toString(16).padStart(8, "0")}`, stream: "s", ts, actor, op: "update",
    parents: parents.map((p) => p.id), set: {}, add: {}, remove: {}, body: "", ...over,
  };
}

const shuffle = <T>(a: T[]): T[] => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j]!, b[i]!]; }
  return b;
};

describe("registers", () => {
  test("linear history: last write wins, no conflict", () => {
    const e0 = ev([], { op: "create", set: { status: "open", title: "t" } });
    const e1 = ev([e0], { set: { status: "in-progress" } });
    const e2 = ev([e1], { set: { status: "review" } });
    const { state } = fold("s", [e2, e0, e1]);
    expect(state.fields.status).toEqual({ value: "review", by: e2.id });
    expect(state.fields.title!.value).toBe("t");
    expect(state.conflicts).toEqual([]);
    expect(state.heads).toEqual([e2.id]);
  });

  test("concurrent writes to the same field: conflict, latest shown, others listed", () => {
    const e0 = ev([], { set: { status: "open" } });
    const a = ev([e0], { set: { status: "resolved" } }, "agent-a");
    const b = ev([e0], { set: { status: "wontfix" } }, "agent-b");
    const { state } = fold("s", [e0, a, b]);
    expect(state.conflicts).toEqual(["status"]);
    expect(state.fields.status!.value).toBe("wontfix"); // b has the later timestamp
    expect(state.fields.status!.alternatives).toEqual([{ value: "resolved", by: a.id }]);
    expect(state.heads.sort()).toEqual([a.id, b.id].sort());
  });

  test("concurrent writes that agree are not a conflict", () => {
    const e0 = ev([], { set: { status: "open" } });
    const a = ev([e0], { set: { status: "closed" } });
    const b = ev([e0], { set: { status: "closed" } });
    expect(fold("s", [e0, a, b]).state.conflicts).toEqual([]);
  });

  test("concurrent writes to different fields merge without conflict", () => {
    const e0 = ev([], { set: { status: "open", assignee: "" } });
    const a = ev([e0], { set: { status: "in-progress" } });
    const b = ev([e0], { set: { assignee: "bob" } });
    const { state } = fold("s", [b, a, e0]);
    expect(state.fields.status!.value).toBe("in-progress");
    expect(state.fields.assignee!.value).toBe("bob");
    expect(state.conflicts).toEqual([]);
  });

  test("a write that descends from both sides resolves the conflict; an unrelated write does not", () => {
    const e0 = ev([], { set: { status: "open" } });
    const a = ev([e0], { set: { status: "resolved" } });
    const b = ev([e0], { set: { status: "wontfix" } });
    const comment = ev([a, b], { op: "comment", body: "merged both branches" });
    expect(fold("s", [e0, a, b, comment]).state.conflicts).toEqual(["status"]);
    const fix = ev([comment], { set: { status: "resolved" } });
    const { state } = fold("s", [e0, a, b, comment, fix]);
    expect(state.conflicts).toEqual([]);
    expect(state.fields.status!.value).toBe("resolved");
    expect(state.heads).toEqual([fix.id]);
  });

  test("body_is writes a register (descriptions live in the body)", () => {
    const e0 = ev([], { op: "create", bodyIs: "description", body: "v1" });
    const e1 = ev([e0], { op: "describe", bodyIs: "description", body: "v2" });
    expect(fold("s", [e0, e1]).state.fields.description!.value).toBe("v2");
  });
});

describe("sets (observed-remove)", () => {
  test("add, remove, re-add", () => {
    const e0 = ev([], { add: { labels: ["ui", "mobile"] } });
    const e1 = ev([e0], { remove: { labels: ["mobile"] } });
    expect(fold("s", [e0, e1]).state.sets.labels).toEqual(["ui"]);
    const e2 = ev([e1], { add: { labels: ["mobile"] } });
    expect(fold("s", [e0, e1, e2]).state.sets.labels).toEqual(["ui", "mobile"]);
  });

  test("concurrent add and remove of the same label: the add wins", () => {
    const e0 = ev([], { add: { labels: ["ui"] } });
    const rm = ev([e0], { remove: { labels: ["ui"] } });
    const add = ev([e0], { add: { labels: ["ui"] } });
    expect(fold("s", [e0, rm, add]).state.sets.labels).toEqual(["ui"]);
  });

  test("concurrent additions of different labels both survive", () => {
    const e0 = ev([], { add: { labels: [] } });
    const a = ev([e0], { add: { labels: ["perf"] } });
    const b = ev([e0], { add: { labels: ["auth"] } });
    expect(fold("s", [e0, a, b]).state.sets.labels!.sort()).toEqual(["auth", "perf"]);
    expect(fold("s", [e0, a, b]).state.conflicts).toEqual([]);
  });
});

describe("partial histories (branches not merged here)", () => {
  // main: e0. Branch A: a1. Branch B's writer saw a1 in the live view.
  const e0 = ev([], { op: "create", set: { status: "open" } });
  const a1 = ev([e0], { set: { status: "in-progress" } });

  test("parents = live heads ∪ branch heads: no false conflict on either side of the merge", () => {
    const b1 = ev([a1, e0], { set: { status: "review" } });
    for (const set of [[e0, b1], [e0, a1, b1]]) {
      const { state } = fold("s", set);
      expect(state.conflicts).toEqual([]);
      expect(state.fields.status!.value).toBe("review");
    }
    expect(fold("s", [e0, b1]).state.missing).toEqual([a1.id]);
    expect(fold("s", [e0, a1, b1]).state.missing).toEqual([]);
  });

  test("…whereas parents = live heads alone would show a false conflict on branch B", () => {
    const b1 = ev([a1], { set: { status: "review" } });
    expect(fold("s", [e0, b1]).state.conflicts).toEqual(["status"]);
  });
});

describe("robustness", () => {
  test("causal order wins over timestamps that lie", () => {
    const e0 = ev([], { set: { x: "1" } });
    const e1 = ev([e0], { set: { x: "2" } });
    // hand-made child with an older timestamp than its parent
    const liar: LedgerEvent = { ...ev([e1], { set: { x: "3" } }), id: `${tsFromMs(T0 - 99_000)}-x-00000001` };
    const { state, events } = fold("s", [liar, e1, e0]);
    expect(events.map((e) => e.id)).toEqual([e0.id, e1.id, liar.id]);
    expect(state.fields.x!.value).toBe("3");
  });

  test("duplicates are idempotent; same id with different content is flagged and resolved deterministically", () => {
    const e0 = ev([], { set: { x: "1" } });
    expect(fold("s", [e0, e0, { ...e0 }]).state.count).toBe(1);
    const evil = { ...e0, set: { x: "2" } };
    const r1 = fold("s", [e0, evil]).state, r2 = fold("s", [evil, e0]).state;
    expect(r1.warnings.length).toBe(1);
    expect(r1.fields).toEqual(r2.fields);
  });

  test("two independent starts in one stream (an id collision between machines) are flagged", () => {
    const a = ev([], { op: "create", set: { title: "one" } });
    const b = ev([], { op: "create", set: { title: "two" } });
    expect(fold("s", [a, b]).state.warnings.some((w) => w.includes("collision"))).toBe(true);
    expect(fold("s", [a]).state.warnings).toEqual([]);
  });

  test("parent cycles do not hang and stay deterministic", () => {
    const a = ev([], { set: { x: "a" } });
    const b = ev([a], { set: { x: "b" } });
    const a2 = { ...a, parents: [b.id] };
    const r = fold("s", [a2, b]).state;
    expect(r.warnings.some((w) => w.includes("cycle"))).toBe(true);
    expect(fold("s", [b, a2]).state.fields).toEqual(r.fields);
  });
});

describe("convergence (property tests over random multi-replica histories)", () => {
  // Several replicas (branches / machines) write concurrently and occasionally
  // exchange events (merge). Every replica's writes use its local heads as parents.
  function simulate(replicas: number, steps: number) {
    const sets: Map<string, LedgerEvent>[] = Array.from({ length: replicas }, () => new Map());
    const root = ev([], { op: "create", set: { status: "open", owner: "" }, add: { labels: ["seed"] } });
    sets.forEach((s) => s.set(root.id, root));
    const vals = ["open", "in-progress", "review", "closed"];
    const labels = ["ui", "api", "perf", "seed"];
    for (let i = 0; i < steps; i++) {
      const r = Math.floor(Math.random() * replicas);
      const local = sets[r]!;
      if (Math.random() < 0.25) { // merge another replica into this one
        for (const [id, e] of sets[Math.floor(Math.random() * replicas)]!) local.set(id, e);
        continue;
      }
      const heads = fold("s", [...local.values()]).state.heads.map((h) => local.get(h)!);
      const over: Partial<LedgerEvent> = {};
      const k = Math.random();
      if (k < 0.4) over.set = { status: vals[Math.floor(Math.random() * vals.length)]! };
      else if (k < 0.55) over.set = { owner: `r${r}` };
      else if (k < 0.7) over.add = { labels: [labels[Math.floor(Math.random() * labels.length)]!] };
      else if (k < 0.85) {
        const cur = fold("s", [...local.values()]).state.sets.labels ?? [];
        if (cur.length) over.remove = { labels: [cur[Math.floor(Math.random() * cur.length)]!] };
      } else { over.op = "comment"; over.body = `note ${i}`; }
      const e = ev(heads, over, `r${r}`);
      local.set(e.id, e);
    }
    return sets;
  }

  test("fold depends only on the set of events: any order, any duplication", () => {
    for (let trial = 0; trial < 40; trial++) {
      const sets = simulate(4, 60);
      const all = new Map<string, LedgerEvent>();
      for (const s of sets) for (const [id, e] of s) all.set(id, e);
      const events = [...all.values()];
      const ref = fold("s", events).state;
      for (let k = 0; k < 5; k++) {
        const again = fold("s", shuffle([...events, ...events.slice(0, 7)])).state;
        expect(again).toEqual(ref);
      }
    }
  });

  test("merging is commutative and associative (state of A∪B∪C is independent of merge order)", () => {
    for (let trial = 0; trial < 40; trial++) {
      const [A, B, C] = simulate(3, 50).map((s) => [...s.values()]);
      const ab_c = fold("s", [...A!, ...B!, ...C!]).state;
      const c_ba = fold("s", [...C!, ...B!, ...A!]).state;
      const bc_a = fold("s", [...B!, ...C!, ...A!]).state;
      expect(c_ba).toEqual(ab_c);
      expect(bc_a).toEqual(ab_c);
    }
  });

  test("every event comes after all of its parents in the fold order", () => {
    for (let trial = 0; trial < 20; trial++) {
      const all = new Map<string, LedgerEvent>();
      for (const s of simulate(4, 60)) for (const [id, e] of s) all.set(id, e);
      const { events } = fold("s", [...all.values()]);
      const pos = new Map(events.map((e, i) => [e.id, i]));
      for (const e of events) for (const p of e.parents) if (pos.has(p)) expect(pos.get(p)!).toBeLessThan(pos.get(e.id)!);
    }
  });

  test("a writer who has seen everything settles every field (no conflict survives a full merge + write)", () => {
    for (let trial = 0; trial < 20; trial++) {
      const all = new Map<string, LedgerEvent>();
      for (const s of simulate(4, 60)) for (const [id, e] of s) all.set(id, e);
      const st = fold("s", [...all.values()]).state;
      const settle = ev(st.heads.map((h) => all.get(h)!), { set: Object.fromEntries(st.conflicts.map((f) => [f, "settled"])) });
      const after = fold("s", [...all.values(), settle]).state;
      expect(after.conflicts).toEqual([]);
      expect(after.heads).toEqual([settle.id]);
    }
  });
});
