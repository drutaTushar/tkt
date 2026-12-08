import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, git, ok, project, tempDir, tkt } from "./harness";

// The Claude Code skill: embedded in the binary, installed by `tkt init`,
// updated by `tkt migrate`, which also retires the v1 /tkt and /bug commands.

afterAll(cleanup);

const SRC = join(import.meta.dir, "..", "..", ".claude", "skills", "tkt");
const FILES = ["SKILL.md", "reference.md"];
const source = (f: string) => readFileSync(join(SRC, f), "utf8");
const installed = (r: string, f: string) => readFileSync(join(r, ".claude", "skills", "tkt", f), "utf8");

/** A home directory with no Claude commands, so the developer's own ~/.claude never leaks into a test. */
const home = () => ({ HOME: tempDir("tkt-home-") });

describe("skill", () => {
  test("init installs the skill, reports it up to date next time, and never overwrites a changed copy", async () => {
    const r = tempDir("tkt-init-");
    git(r, "init", "-q", "-b", "main");
    const env = home();
    const first = await tkt(r, ["init"], { env });
    expect(first.code).toBe(0);
    expect(first.out).toContain("Claude Code skill .claude/skills/tkt: SKILL.md, reference.md installed.");
    for (const f of FILES) expect(installed(r, f)).toBe(source(f));
    expect(source("SKILL.md")).toMatch(/^---\nname: tkt\ndescription: .{50,1024}\n---\n/);

    expect((await tkt(r, ["init"], { env })).out).toContain("Claude Code skill .claude/skills/tkt: up to date.");

    const path = join(r, ".claude", "skills", "tkt", "SKILL.md");
    writeFileSync(path, source("SKILL.md") + "\nOur own addition.\n");
    const again = await tkt(r, ["init"], { env });
    expect(again.out).toContain("SKILL.md differ from this tkt's version and were kept; tkt migrate replaces them.");
    expect(installed(r, "SKILL.md")).toContain("Our own addition.");
  });

  test("migrate updates the skill and installs the git hooks; --dry-run changes nothing", async () => {
    const r = project();
    const env = home();
    mkdirSync(join(r, ".claude", "skills", "tkt"), { recursive: true });
    writeFileSync(join(r, ".claude", "skills", "tkt", "SKILL.md"), "old skill\n");

    const dry = await ok(r, ["migrate", "--dry-run"], { env });
    expect(dry.skill).toEqual([
      { file: ".claude/skills/tkt/SKILL.md", action: "updated" },
      { file: ".claude/skills/tkt/reference.md", action: "installed" },
    ]);
    expect(installed(r, "SKILL.md")).toBe("old skill\n");
    expect(existsSync(join(r, ".claude", "skills", "tkt", "reference.md"))).toBe(false);

    const m = await ok(r, ["migrate"], { env });
    expect(m.skill.map((f: any) => f.action)).toEqual(["updated", "installed"]);
    for (const f of FILES) expect(installed(r, f)).toBe(source(f));
    expect(m.notes.join("\n")).toContain("git hooks: post-checkout, post-merge, post-rewrite");
    expect(readdirSync(join(r, ".git", "hooks"))).toContain("post-merge");
    expect((await ok(r, ["migrate"], { env })).skill.map((f: any) => f.action)).toEqual(["unchanged", "unchanged"]);
  });

  test("migrate retires the v1 /tkt and /bug commands (with a backup) and leaves other commands alone", async () => {
    const r = project();
    const env = home();
    const cmds = join(r, ".claude", "commands");
    mkdirSync(cmds, { recursive: true });
    writeFileSync(join(cmds, "tkt.md"), "# Ticket Operations\n\nv1 instructions\n");
    writeFileSync(join(cmds, "bug.md"), "# Our own bug flow\n\nnot tkt's\n");
    writeFileSync(join(cmds, "deploy.md"), "# Deploy\n");

    expect((await tkt(r, ["init"], { env })).out).toContain(".claude/commands/tkt.md: commands from an earlier tkt; tkt migrate replaces them with the skill.");
    expect((await ok(r, ["migrate", "--dry-run"], { env })).commands_removed).toEqual([".claude/commands/tkt.md"]);
    expect(existsSync(join(cmds, "tkt.md"))).toBe(true);

    const m = await ok(r, ["migrate"], { env });
    expect(m.commands_removed).toEqual([".claude/commands/tkt.md"]);
    expect(readdirSync(cmds).sort()).toEqual(["bug.md", "deploy.md"]);
    expect(readFileSync(join(m.backup, "claude-commands", "tkt.md"), "utf8")).toContain("v1 instructions");
  });

  test("commands from an earlier tkt in the home directory are reported, never touched", async () => {
    const r = project();
    const env = home();
    mkdirSync(join(env.HOME, ".claude", "commands"), { recursive: true });
    writeFileSync(join(env.HOME, ".claude", "commands", "bug.md"), "# File a Bug Ticket\n");
    const m = await ok(r, ["migrate"], { env });
    expect(m.notes.join("\n")).toContain(`${join(env.HOME, ".claude", "commands", "bug.md")}: commands from an earlier tkt in your home directory`);
    expect(existsSync(join(env.HOME, ".claude", "commands", "bug.md"))).toBe(true);
  });
});
