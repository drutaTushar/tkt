import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { findRoot } from "../config";
import { TktError } from "../errors";
import { locateRepo } from "../ledger/git";
import { legacyNotes, skillNotes, syncSkill } from "../skill";
import { Tickets } from "../tickets";
import { renderAll } from "../view";

/**
 * tkt init: create .tickets/ with a starter config, or, in a project that has
 * one, bring the rest up to date. Either way it makes sure .tickets/.gitignore
 * covers what must never be committed, installs the git hooks that keep
 * .tickets/.view fresh, and installs the Claude Code skill (never replacing a
 * changed one: tkt migrate does that). Safe to run again at any time.
 */
export function cmdInit(cwd: string) {
  let root: string;
  try { root = findRoot(cwd); } catch { root = cwd; }
  const ticketsDir = join(root, ".tickets");
  const configFile = join(ticketsDir, "config.yml");
  const fresh = !existsSync(configFile);

  if (fresh) writeConfig(root, ticketsDir, configFile);
  const ignored = ensureGitignore(ticketsDir);
  const notes = installHooks(root);
  notes.push(...skillNotes(syncSkill(root, { overwrite: false })), ...legacyNotes(root, false));
  if (!fresh) {
    try {
      const view = renderAll(Tickets.open({ root }));
      notes.push(`.tickets/.view: ${view.written} written, ${view.removed} removed.`);
    } catch (e) {
      if (!(e instanceof TktError)) throw e;
      notes.push(e.message);
    }
  }
  if (ignored.length) notes.unshift(`.tickets/.gitignore: added ${ignored.join(" ")}`);
  console.log([
    fresh ? "Initialized .tickets/ — edit .tickets/config.yml to set your project values." : `Already initialized (${root}); checked the rest.`,
    ...notes.map((n) => `  ${n}`),
  ].join("\n"));
}

function writeConfig(root: string, ticketsDir: string, configFile: string) {
  mkdirSync(join(ticketsDir, "templates"), { recursive: true });

  writeFileSync(
    configFile,
    `project:
  name: ${root.split("/").pop()}
  repo: owner/repo

team:
  - ${process.env.USER ?? "you"}

components:
  - Frontend
  - Backend
  - API
  - Auth
  - Database
  - Infra
  - Other

labels:
  - regression
  - performance
  - security
  - good-first-issue

environments:
  - Production
  - Staging
  - Dev
  - Local

severities:   [Blocker, Critical, Major, Minor, Trivial]
priorities:   [P0, P1, P2, P3]
types:        [Bug, Regression, Security, Performance, UX, Build, Feature, Task]
statuses:     [open, in-progress, review, closed, wontfix]

defaults:
  severity: Major
  priority: P2
  environment: Dev
  type: Bug

# How claims move tickets (tkt claim / release / list --ready).
workflow:
  claimable: [open]
  claimed: in-progress
  released: open
  done: [closed, wontfix]
  require_actor: false   # true: writes fail unless TKT_ACTOR is set (recommended for agent factories)
`
  );

}

/** Never committed: the rendered view, the live store of a project outside git, temp files. */
const IGNORE = [".view/", ".live/", "*.tmp"];

/** Append the missing IGNORE lines; returns the ones added. */
export function ensureGitignore(ticketsDir: string): string[] {
  const path = join(ticketsDir, ".gitignore");
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch {}
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = IGNORE.filter((l) => !have.has(l));
  if (missing.length) writeFileSync(path, text + (text && !text.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  return missing;
}

// ── Git hooks (docs/tkt-v2-spec.md §5) ────────────────────────────────────

const HOOKS = ["post-checkout", "post-merge", "post-rewrite"];
const MARK = "# tkt: refresh the rendered ticket view";
const LINE = "tkt sync --quiet >/dev/null 2>&1 || true";

/**
 * Install hooks that run `tkt sync --quiet` after git changes a checkout.
 * Hooks that are not ours, and hook directories set with core.hooksPath
 * (husky and similar), are never edited: we print the line to add instead.
 */
export function installHooks(root: string): string[] {
  const repo = locateRepo(root);
  if (!repo) return ["not a git repository: no hooks installed."];
  const r = Bun.spawnSync(["git", "config", "--get", "core.hooksPath"], { cwd: root });
  const custom = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  if (custom) {
    return [`core.hooksPath is ${custom}: to keep .tickets/.view fresh, add this line to its ${HOOKS.join(", ")} hooks:`, `    ${LINE}`];
  }
  const dir = join(repo.commonDir, "hooks");
  mkdirSync(dir, { recursive: true });
  const notes: string[] = [];
  const installed: string[] = [];
  for (const name of HOOKS) {
    const path = join(dir, name);
    let existing: string | null = null;
    try { existing = readFileSync(path, "utf8"); } catch {}
    if (existing !== null && !existing.includes(MARK)) {
      notes.push(`${path} exists and is not tkt's: add this line to it:`, `    ${LINE}`);
      continue;
    }
    writeFileSync(path, hookScript());
    chmodSync(path, 0o755);
    installed.push(name);
  }
  if (installed.length) notes.unshift(`git hooks: ${installed.join(", ")} (they run tkt sync --quiet)`);
  return notes;
}

function hookScript(): string {
  const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  // The tkt that ran init: a compiled binary, or bun plus the script during development.
  const compiled = !/^bun(\.exe)?$/.test(basename(process.execPath));
  const self = compiled ? [process.execPath] : [process.execPath, Bun.main];
  return `#!/bin/sh
${MARK} (.tickets/.view) after git changed this checkout.
# Installed by "tkt init" (run it again to update it); delete this file to opt out.
# It never fails the git command.
if [ -x ${sq(self[0]!)} ]; then
  ${self.map(sq).join(" ")} sync --quiet >/dev/null 2>&1
elif command -v tkt >/dev/null 2>&1; then
  tkt sync --quiet >/dev/null 2>&1
fi
exit 0
`;
}
