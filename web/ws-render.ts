// Heuristics for drawing a workstream's free-form state, shared by the Dashboard, Outline and
// Tables views of web/app.tsx. A workstream's state has no fixed shape, so these functions guess
// what each part is from its form and key names: status words, test results, sets of like
// objects, the role of a section. A shape's display hints (src/ws.ts, Display) override the
// guesses wherever they say something. Pure functions, no React: test/ws-render.test.ts.

export const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const scalarText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
export const label = (k: string) => k.replace(/[_-]+/g, " ");
export const short = (v: unknown) => !isPlain(v) && !Array.isArray(v) && scalarText(v).length <= 48;

// ── Display hints, as a shape declares them (checked by the server when it loads the shape) ──

export type HintView = "steps" | "list" | "table" | "checklist" | "bullets" | "links" | "fields" | "text";
export interface SectionHint { view?: HintView; title?: string; status?: string; place?: "main" | "side" }
export interface Display {
  sections?: Record<string, SectionHint>;
  statuses?: Record<string, "done" | "active" | "todo" | "waiting" | "failed" | "dropped">;
  kinds?: Record<string, "blue" | "purple" | "green" | "amber" | "red" | "grey" | "teal" | "pink">;
}

// ── Tones: what a status word means, drawn as a colour ──

export type Tone = "ok" | "run" | "todo" | "warn" | "bad" | "off";
const TONE_WORDS: [Tone, string][] = [
  ["ok", "done passed pass passing ok green merged closed complete completed confirmed fixed resolved shipped released accepted success succeeded verified"],
  ["run", "in-progress active testing running review in-review doing wip started implementing ongoing building"],
  ["todo", "todo to-do open pending planned queued not-started new proposed draft backlog"],
  ["warn", "paused waiting on-hold hold design investigating flaky partial at-risk needs-review unknown stale"],
  ["bad", "blocked failed fail failing error broken red rejected regressed critical"],
  ["off", "dropped skipped wontfix cancelled canceled ruled-out obsolete abandoned superseded n/a"],
];
const TONE_OF = new Map(TONE_WORDS.flatMap(([t, ws]) => ws.split(" ").map((w) => [w, t] as const)));
export const TONE_MARK: Record<Tone, string> = { ok: "✓", run: "●", todo: "○", warn: "◐", bad: "✗", off: "–" };
const HINT_TONE: Record<string, Tone> = { done: "ok", active: "run", todo: "todo", waiting: "warn", failed: "bad", dropped: "off" };

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_]+/g, "-");

/** A status word's tone: the shape's own words first, then the config's done statuses (green), then the built-in vocabulary. */
export function toneOf(v: unknown, done: string[] = [], statuses: Display["statuses"] = {}): Tone | null {
  if (typeof v !== "string") return null;
  const s = norm(v);
  if (!s || s.length > 24) return null;
  for (const [w, t] of Object.entries(statuses ?? {})) if (norm(w) === s) return HINT_TONE[t] ?? null;
  if (done.some((d) => d.toLowerCase() === s)) return "ok";
  return TONE_OF.get(s) ?? null;
}

// ── Test results ──

export interface PassFail { passed: number | null; failed: number; total: number | null }

/** Test results in an object ({passed, failed}) or in text ("176 pass, 0 fail", "41 of 43 pass", or "41/43" when testy: inside a tests section). */
export function passFailOf(v: unknown, testy = false): PassFail | null {
  if (isPlain(v)) {
    const num = (re: RegExp) => { for (const [k, x] of Object.entries(v)) if (re.test(k) && typeof x === "number") return x; return null; };
    const p = num(/^(passed|pass|passing)$/i), f = num(/^(failed|fail|failing|failures|errors)$/i), t = num(/^total$/i);
    return p !== null || f !== null ? { passed: p, failed: f ?? 0, total: t ?? (p !== null && f !== null ? p + f : null) } : null;
  }
  if (typeof v !== "string" || v.length > 200) return null;
  const ofPass = /(\d+)\s*(?:\/|of)\s*(\d+)\s*(?:tests?\s*)?(?:pass|ok|green)/i.exec(v);
  if (ofPass) return { passed: +ofPass[1]!, failed: +ofPass[2]! - +ofPass[1]!, total: +ofPass[2]! };
  const p = /(\d+)\s*(?:tests?\s*)?(?:pass(?:ed|es|ing)?\b|ok\b)/i.exec(v), f = /(\d+)\s*(?:tests?\s*)?(?:fail(?:ed|s|ures?|ing)?\b|errors?\b)/i.exec(v);
  if (p || f) return { passed: p ? +p[1]! : null, failed: f ? +f[1]! : 0, total: p && f ? +p[1]! + +f[1]! : null };
  const of = testy ? /(\d+)\s*(?:\/|of)\s*(\d+)/.exec(v) : null;
  return of ? { passed: +of[1]!, failed: +of[2]! - +of[1]!, total: +of[2]! } : null;
}

/** Every test result in a section, added up: how many failing, in how many results. */
export function failingIn(v: unknown): { failing: number; suites: number } {
  let failing = 0, suites = 0;
  const visit = (x: unknown, testy: boolean) => {
    const pf = passFailOf(x, testy);
    if (pf) { suites++; failing += pf.failed; return; }
    if (isPlain(x)) Object.entries(x).forEach(([k, y]) => visit(y, testy || /test|suite|last|result/i.test(k)));
    else if (Array.isArray(x)) x.forEach((y) => visit(y, testy));
  };
  visit(v, true);
  return { failing, suites };
}

// ── Sets of like objects ──

const STATUS_KEY = /^(status|state|result|outcome|verdict|health)$/i;
export const isStatusKey = (k: string) => STATUS_KEY.test(k);
const TITLE_KEYS = ["name", "title", "decision", "idea", "question", "hypothesis", "step", "task", "what", "summary", "suite", "description"];

export interface Coll { keyed: boolean; items: { key: string; obj: Record<string, unknown> }[]; cols: string[]; title: string | null; status: string | null }

/** A set of like objects: an object whose values are all objects (keyed by name), or an array of objects. The hint can name the headline and status keys. */
export function collectionOf(v: unknown, hint: SectionHint = {}, tone: (x: unknown) => Tone | null = (x) => toneOf(x)): Coll | null {
  const entries: [string, unknown][] | null = Array.isArray(v) ? v.map((x, i) => [String(i + 1), x]) : isPlain(v) ? Object.entries(v) : null;
  if (!entries?.length || !entries.every(([, x]) => isPlain(x))) return null;
  const items = entries.map(([key, x]) => ({ key, obj: x as Record<string, unknown> }));
  const cols: string[] = [];
  for (const { obj } of items) for (const k of Object.keys(obj)) if (!cols.includes(k)) cols.push(k);
  const title = (hint.title && cols.includes(hint.title) ? hint.title : null)
    ?? TITLE_KEYS.find((k) => items.some((i) => typeof i.obj[k] === "string"))
    ?? cols.find((c) => items.every((i) => i.obj[c] === undefined || typeof i.obj[c] === "string")) ?? null;
  const status = (hint.status && cols.includes(hint.status) ? hint.status : null)
    ?? cols.find((c) => STATUS_KEY.test(c))
    ?? cols.find((c) => c !== title && items.every((i) => i.obj[c] === undefined || tone(i.obj[c]) !== null)) ?? null;
  return { keyed: !Array.isArray(v), items, cols, title, status };
}

/** The tones of a set's items by their status: a phases bar, "n of m done". */
export function phaseTones(v: unknown, tone: (x: unknown) => Tone | null, hint: SectionHint = {}): (Tone | null)[] {
  const c = collectionOf(v, hint, tone);
  return c?.status ? c.items.map((i) => tone(i.obj[c.status!])) : [];
}

// ── What a top-level section is ──

export type Role = "phases" | "tests" | "decisions" | "next" | "risks" | "questions" | "docs" | "goal" | "other";
const VIEW_ROLE: Partial<Record<HintView, Role>> = { steps: "phases", checklist: "next", links: "docs" };

/** A section's role, from the hint's view if it has one, else from its key (and form). */
export function roleOf(key: string, v: unknown, hint: SectionHint = {}): Role {
  if (hint.view && VIEW_ROLE[hint.view]) return VIEW_ROLE[hint.view]!;
  const k = key.toLowerCase();
  if (/^(phases?|steps?|milestones?|stages?|plan|tasks?|parts?|work)$/.test(k)) return "phases";
  if (/test|suites?|checks?|^ci$|coverage/.test(k)) return "tests";
  if (/decisions?|adrs?|choices/.test(k)) return "decisions";
  if (/^(next|next[-_ ]?steps?|todo|to[-_]?do|actions?)$/.test(k)) return "next";
  if (/blockers?|risks?|problems?|issues?/.test(k)) return "risks";
  if (/questions?|^open$|unknowns?/.test(k)) return "questions";
  if (/^(docs?|links?|refs?|references?|files?|reading)$/.test(k)) return "docs";
  if (/^(goal|objective|purpose|scope|why)$/.test(k)) return "goal";
  return collectionOf(v)?.status ? "phases" : "other";
}

const SIDE_ROLES = new Set<Role>(["next", "risks", "questions", "docs", "tests"]);
/** Which column of the dashboard a section goes in: the hint's place, else by role. */
export const placeOf = (role: Role, hint: SectionHint = {}): "main" | "side" => hint.place ?? (SIDE_ROLES.has(role) ? "side" : "main");

/** Sections the shape lists come first, in its order; the rest keep the state's order. */
export function orderSections<T>(sections: [string, T][], display: Display = {}): [string, T][] {
  const listed = Object.keys(display.sections ?? {});
  const rank = (k: string) => (listed.includes(k) ? listed.indexOf(k) : listed.length);
  return sections.map((s, i) => [s, i] as const).sort((a, b) => rank(a[0][0]) - rank(b[0][0]) || a[1] - b[1]).map(([s]) => s);
}

// ── Journal ──

const KIND_HUE: Record<string, number> = { step: 0, progress: 0, decision: 1, adr: 1, "test-run": 2, test: 2, check: 2, finding: 3, observation: 3, bug: 4, failure: 4, incident: 4, note: 5, experiment: 6, spike: 6, idea: 7, question: 7 };
const COLOR_HUE: Record<string, number> = { blue: 0, purple: 1, green: 2, amber: 3, red: 4, grey: 5, teal: 6, pink: 7 };

/** A journal kind's colour (0–7): the shape's choice, else a known kind's, else a stable hash of the name. */
export function kindHue(kind: string, colors: Display["kinds"] = {}): number {
  const k = kind.toLowerCase();
  for (const [name, c] of Object.entries(colors ?? {})) if (name.toLowerCase() === k && c in COLOR_HUE) return COLOR_HUE[c]!;
  if (k in KIND_HUE) return KIND_HUE[k]!;
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 8;
}

/** The first longer text of an entry, for a one-line preview under its headline. */
export function previewOf(e: Record<string, unknown>): string {
  for (const k of ["what", "why", "summary", "result", "notes", "note", "detail", "details", "chosen", "description"]) if (typeof e[k] === "string") return e[k] as string;
  const s = Object.entries(e).find(([k, x]) => k !== "title" && k !== "kind" && typeof x === "string" && x.length > 20);
  return s ? (s[1] as string) : "";
}
