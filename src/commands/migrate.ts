import { copyFileSync, mkdirSync, readFileSync, unlinkSync } from "fs";
import { basename, dirname, join, relative } from "path";
import { TktError } from "../errors";
import { parseFlags } from "../flags";
import { actorSlug, type EventDraft } from "../ledger/event";
import { parse } from "../markdown";
import { print, warn } from "../out";
import type { Ticket as V1Ticket } from "../schema";
import { Tickets, v1TicketFiles, type Ticket } from "../tickets";
import { legacyCommands, legacyNotes, removeLegacyCommands, skillNotes, syncSkill } from "../skill";
import { renderAll } from "../view";
import { ensureGitignore, installHooks } from "./init";

// tkt migrate [--dry-run] (docs/tkt-v2-spec.md §8): v1 ticket files become
// ledger events. Idempotent: a ticket that already exists as a stream gets
// only the difference, so a late branch that edited a v1 file can be merged
// by keeping that file and running migrate again.
//
// It also brings the rest of the project up to this tkt version: the Claude
// Code skill is replaced with this version's (it is committed: git diff shows
// the change), the /tkt and /bug commands of earlier versions are removed
// (with a copy in the backup), and the git hooks are installed.

interface Step { draft: EventDraft; actor: string; at: number; create?: boolean }
interface Plan { file: string; id: string; title: string; kind: "new" | "update" | "unchanged"; steps: Step[]; notes: string[] }

const SCALARS = [
  "title", "type", "status", "severity", "priority", "component", "reporter", "assignee", "environment",
  "affected_version", "date_observed", "screenshot", "logfile",
] as const;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function cmdMigrate(args: string[]) {
  const flags = parseFlags(args, ["dry-run", "json"]);
  const dry = flags.has("dry-run");
  const t = Tickets.open({ allowV1: true });
  const files = v1TicketFiles(t.dir);

  // Read everything first: one unreadable file stops the migration before anything is written.
  const parsed: { file: string; v1: V1Ticket }[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      const v1 = parse(readFileSync(join(t.dir, file), "utf8"));
      if (basename(file, ".md") !== v1.id) throw new Error(`file name does not match its id "${v1.id}"`);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v1.id)) throw new Error(`id "${v1.id}" cannot be a ticket id`);
      parsed.push({ file, v1 });
    } catch (e: any) {
      errors.push(`.tickets/${file}: ${e.message}`);
    }
  }
  const dupes = parsed.filter((p, i) => parsed.findIndex((q) => q.v1.id === p.v1.id) !== i);
  for (const d of dupes) errors.push(`.tickets/${d.file}: duplicate id ${d.v1.id}`);
  if (errors.length) throw new TktError(`Nothing was migrated; fix these v1 files first:\n${errors.map((e) => `  ${e}`).join("\n")}`);

  const plans = parsed.map(({ file, v1 }) => planFor(t, file, v1));
  if (dry) {
    const skill = syncSkill(t.root, { overwrite: true, dry: true });
    const commands = legacyCommands(t.root).map((p) => relative(t.root, p));
    const notes = [...skillNotes(skill, true), ...commands.map((c) => `${c} would be removed (replaced by the skill).`), ...legacyNotes(t.root, true)];
    print({ dry_run: true, tickets: plans.map(summary), skill, commands_removed: commands, notes },
      () => [plans.length ? render(plans, true) : "No v1 ticket files.", ...notes].join("\n"));
    return;
  }

  const backup = join(dirname(t.ledger.livePath), "v1-backup", new Date().toISOString().replace(/[-:]/g, "").slice(0, 15));
  for (const p of plans) {
    for (const s of p.steps) t.ledger.appendAs(p.id, s.draft, { actor: s.actor, at: s.at }, s.create ? { create: true } : {});
    // Removed only once its events are written; a copy is kept, as untracked files are not in git.
    mkdirSync(join(backup, dirname(p.file)), { recursive: true });
    copyFileSync(join(t.dir, p.file), join(backup, p.file));
    unlinkSync(join(t.dir, p.file));
  }
  for (const f of ["tickets.db", "tickets.db-shm", "tickets.db-wal"]) {
    try { unlinkSync(join(t.dir, f)); } catch {}
  }
  ensureGitignore(t.dir);
  if (plans.length) renderAll(t);

  const skill = syncSkill(t.root, { overwrite: true });
  const commands = removeLegacyCommands(t.root, backup).map((p) => relative(t.root, p));
  const notes = [
    ...skillNotes(skill), ...commands.map((c) => `${c} removed (replaced by the skill; a copy is in the backup).`),
    ...legacyNotes(t.root, true), ...installHooks(t.root),
  ];
  const backedUp = plans.length || commands.length ? backup : null;
  print({ dry_run: false, tickets: plans.map(summary), backup: backedUp, skill, commands_removed: commands, notes }, () => [
    plans.length ? `${render(plans, false)}\n\nv1 files are removed; copies are in ${backup}` : "No v1 ticket files.",
    ...notes,
    ...(plans.length || commands.length || skill.some((f) => f.action !== "unchanged")
      ? ["Review with: git status .tickets .claude", "Then commit: git add .tickets .claude && git commit -m \"tkt: migrate to v2\""] : []),
  ].join("\n"));
}

function planFor(t: Tickets, file: string, v1: V1Ticket): Plan {
  const notes = [...(v1.warnings ?? [])];
  const fields: Record<string, string> = {};
  for (const f of SCALARS) fields[f] = v1[f] ?? "";
  fields.reproducible = v1.reproducible ? "true" : "false";
  fields.repro_rate = String(v1.repro_rate);
  for (const [k, v] of Object.entries(v1.extra)) {
    if (!KEY_RE.test(k)) { notes.push(`field "${k}" dropped: not a valid field name`); continue; }
    fields[k] = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  for (const [k, v] of Object.entries(fields)) {
    if (!v || !(SCALARS as readonly string[]).includes(k) && k !== "reproducible" && k !== "repro_rate") continue;
    try { fields[k] = t.canonical(k, v); }
    catch { notes.push(`${k} "${v}" is not in config.yml: kept as-is (tkt config validate will report it)`); }
  }
  const labels = v1.labels.map((l) => (t.cfg.labels ?? []).find((c) => c.toLowerCase() === l.toLowerCase()) ?? l);
  const created = toMs(v1.created_at);
  const reporter = fields.reporter || "unknown";
  const comments = v1.comments.map((c) => ({ actor: c.author || "unknown", at: toMs(c.created_at, created), body: c.body }));

  const cur = t.get(v1.id);
  if (!cur) {
    const set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ""));
    const draft: EventDraft = { op: "migrate", set, add: labels.length ? { labels } : {} };
    if (v1.description.trim()) { draft.bodyIs = "description"; draft.body = v1.description; }
    return {
      file, id: v1.id, title: v1.title, kind: "new", notes,
      steps: [{ draft, actor: reporter, at: created, create: true },
        ...comments.filter((c) => c.body.trim()).map((c) => ({ draft: { op: "comment", body: c.body }, actor: c.actor, at: c.at }))],
    };
  }

  // Already a stream: a late branch edited the v1 file. The file holds every
  // field, not just the ones that branch changed, so compare it with what the
  // first migration recorded (the base) and apply only what differs from that;
  // later v2 changes to other fields stay.
  const first = t.log(v1.id)[0];
  const base = first?.op === "migrate"
    ? { set: first.set, labels: first.add.labels ?? [], description: first.body_is === "description" ? first.body : "" }
    : { set: cur.fields, labels: cur.sets.labels ?? [], description: cur.fields.description ?? "" };
  const set: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== (base.set[k] ?? "") && v !== (cur.fields[k] ?? "")) set[k] = v;
  }
  const have = cur.sets.labels ?? [];
  const add = labels.filter((l) => !base.labels.includes(l) && !have.includes(l));
  const remove = base.labels.filter((l) => !labels.includes(l) && have.includes(l));
  const draft: EventDraft = { op: "migrate", set, add: add.length ? { labels: add } : {}, remove: remove.length ? { labels: remove } : {} };
  if (norm(v1.description) !== norm(base.description) && norm(v1.description) !== norm(cur.fields.description ?? "")) {
    draft.bodyIs = "description";
    draft.body = v1.description;
  }
  const steps: Step[] = [];
  const now = Date.now();
  if (Object.keys(set).length || add.length || remove.length || draft.bodyIs) steps.push({ draft, actor: "migrate", at: now });
  for (const c of missingComments(cur, comments)) steps.push({ draft: { op: "comment", body: c.body }, actor: c.actor, at: c.at });
  return { file, id: v1.id, title: v1.title, kind: steps.length ? "update" : "unchanged", steps, notes };
}

/** v1 comments not yet present, matched by author and text (as a multiset). */
function missingComments(cur: Ticket, comments: { actor: string; at: number; body: string }[]) {
  const key = (actor: string, body: string) => `${actorSlug(actor)}\0${norm(body)}`;
  const pool = new Map<string, number>();
  for (const c of cur.comments) pool.set(key(c.actor, c.body), (pool.get(key(c.actor, c.body)) ?? 0) + 1);
  return comments.filter((c) => {
    if (!c.body.trim()) return false;
    const k = key(c.actor, c.body), n = pool.get(k) ?? 0;
    if (n > 0) { pool.set(k, n - 1); return false; }
    return true;
  });
}

const norm = (s: string) => s.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();

function toMs(iso: string, fallback?: number): number {
  const ms = Date.parse(iso);
  if (Number.isFinite(ms)) return ms;
  if (fallback !== undefined) return fallback;
  warn(`unreadable date "${iso}": using the current time`);
  return Date.now();
}

function summary(p: Plan) {
  return {
    id: p.id, title: p.title, kind: p.kind, file: `.tickets/${p.file}`, events: p.steps.length,
    comments: p.steps.filter((s) => s.draft.op === "comment").length, notes: p.notes,
  };
}

function render(plans: Plan[], dry: boolean): string {
  const lines = plans.map((p) => {
    const n = p.steps.filter((s) => s.draft.op === "comment").length;
    const what = p.kind === "new" ? `new, ${n} comment(s)` : p.kind === "update" ? `already migrated; adds ${p.steps.length} event(s)` : "already migrated; nothing to add";
    return [`  ${p.id}  ${p.title}  (${what})`, ...p.notes.map((x) => `      note: ${x}`)].join("\n");
  });
  return `${dry ? "Would migrate" : "Migrated"} ${plans.length} v1 ticket file(s):\n${lines.join("\n")}`;
}
