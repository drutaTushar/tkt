import { copyFileSync, mkdirSync, readFileSync, unlinkSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { atomicWrite } from "./ledger/fsutil";
// @ts-ignore: text imports, embedded in the compiled binary
import SKILL_MD from "../.claude/skills/tkt/SKILL.md" with { type: "text" };
// @ts-ignore
import REFERENCE_MD from "../.claude/skills/tkt/reference.md" with { type: "text" };

// The Claude Code skill for tkt, embedded in the binary: `tkt init` installs
// it into a repository, `tkt migrate` updates it to this tkt's version. Its
// source is this repository's own installed copy in .claude/skills/tkt/.
// The skill files are committed, so `git diff` shows what an update changed.

export const SKILL_DIR = ".claude/skills/tkt";
const FILES: [string, string][] = [["SKILL.md", SKILL_MD as string], ["reference.md", REFERENCE_MD as string]];

/** kept: the file differs from this version and was left alone (init never overwrites). */
export type SkillAction = "installed" | "updated" | "unchanged" | "kept";
export interface SkillFile { file: string; action: SkillAction }

/** Install the skill under <root>/.claude/skills/tkt. `overwrite` replaces files that differ. */
export function syncSkill(root: string, opts: { overwrite: boolean; dry?: boolean }): SkillFile[] {
  return FILES.map(([name, text]) => {
    const path = join(root, SKILL_DIR, name);
    let cur: string | null = null;
    try { cur = readFileSync(path, "utf8"); } catch {}
    const action: SkillAction = cur === null ? "installed" : cur === text ? "unchanged" : opts.overwrite ? "updated" : "kept";
    if (!opts.dry && (action === "installed" || action === "updated")) {
      mkdirSync(dirname(path), { recursive: true });
      atomicWrite(path, text);
    }
    return { file: `${SKILL_DIR}/${name}`, action };
  });
}

export function skillNotes(files: SkillFile[], dry = false): string[] {
  const by = (a: SkillAction) => files.filter((f) => f.action === a).map((f) => f.file.split("/").pop()).join(", ");
  const notes: string[] = [];
  const verb = (past: string) => (dry ? `would be ${past}` : past);
  if (by("installed")) notes.push(`Claude Code skill ${SKILL_DIR}: ${by("installed")} ${verb("installed")}.`);
  if (by("updated")) notes.push(`Claude Code skill ${SKILL_DIR}: ${by("updated")} ${verb("updated")} to this tkt's version (review with: git diff ${SKILL_DIR}).`);
  if (by("kept")) notes.push(`Claude Code skill ${SKILL_DIR}: ${by("kept")} differ from this tkt's version and were kept; tkt migrate replaces them.`);
  if (!notes.length) notes.push(`Claude Code skill ${SKILL_DIR}: up to date.`);
  return notes;
}

// ── The /tkt and /bug commands of earlier tkt versions ────────────────────

const LEGACY: Record<string, string> = { "tkt.md": "# Ticket Operations", "bug.md": "# File a Bug Ticket" };

/** Command files installed by earlier tkt versions in <base>/.claude/commands (recognised by their first line). */
export function legacyCommands(base: string): string[] {
  return Object.entries(LEGACY).map(([name, head]) => [join(base, ".claude", "commands", name), head] as const)
    .filter(([path, head]) => {
      try { return readFileSync(path, "utf8").split(/\r?\n/).find((l) => l.trim())?.trim() === head; } catch { return false; }
    })
    .map(([path]) => path);
}

/** Move the project's legacy command files into `backup`; returns the paths removed. */
export function removeLegacyCommands(root: string, backup: string): string[] {
  const found = legacyCommands(root);
  if (found.length) mkdirSync(join(backup, "claude-commands"), { recursive: true });
  for (const path of found) {
    copyFileSync(path, join(backup, "claude-commands", path.split("/").pop()!));
    unlinkSync(path);
  }
  return found;
}

/** Warnings about legacy command files that would clash with the skill's name. */
export function legacyNotes(root: string, migrating: boolean): string[] {
  const notes: string[] = [];
  const local = legacyCommands(root);
  if (local.length && !migrating) {
    notes.push(`${local.map((p) => p.slice(root.length + 1)).join(", ")}: commands from an earlier tkt; tkt migrate replaces them with the skill.`);
  }
  const home = homedir();
  const global = home && home !== root ? legacyCommands(home) : [];
  if (global.length) notes.push(`${global.join(", ")}: commands from an earlier tkt in your home directory; delete them, they clash with the tkt skill.`);
  return notes;
}
