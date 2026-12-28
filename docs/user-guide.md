# tkt — User Guide

`tkt` is a ticket system that lives in your git repository. Every action on a ticket (filing it, changing a field, commenting, claiming it) is a small text file committed next to your code. Tickets therefore branch, merge and travel with the code they describe, and their whole history is readable in `git log`.

On one machine, every tkt command sees the **live view**: the state of every ticket across all your worktrees and unmerged branches, committed or not. Several people, Claude sessions or agents can work at once without losing each other's changes.

This guide is for people using tkt. For running many agents on it, read [`factory-contract.md`](factory-contract.md); for what tkt does not do, [`limitations.md`](limitations.md); for changing tkt itself, [`developer-guide.md`](developer-guide.md).

---

## 1. Install

You need `git`. The `tkt` binary is self-contained: it includes the Bun runtime, the web interface and the Claude Code skill.

**From the installer zip:**

```bash
unzip tkt-installer.zip -d tkt-installer
cd your-project
bash /path/to/tkt-installer/install.sh
```

The installer copies `bin/tkt` into your project (and adds it to `.gitignore`), and runs `tkt init` (§2). The report templates are built into tkt (§10).

**From source:** `bun install && bun run build` produces `bin/tkt`.

## 2. Set up a project

```bash
./bin/tkt init
```

`init` is safe to run again. It:
- creates `.tickets/config.yml` (if missing) and `.tickets/templates/` (for your own reports, §10);
- adds `.view/`, `.live/` and `*.tmp` to `.tickets/.gitignore`;
- installs three git hooks (`post-checkout`, `post-merge`, `post-rewrite`) that run `tkt sync --quiet`, so the rendered view follows branch switches and pulls. It never overwrites hooks it did not write; if you already have hooks or use `core.hooksPath`, it prints the line to add yourself;
- installs the Claude Code skill in `.claude/skills/tkt/` (§13). If you have changed your copy, `init` leaves it alone.

Then edit `.tickets/config.yml` for your project (§14) and commit it together with `.claude/skills/tkt/`. Every value written to a ticket is checked against it, so `auth`, `Auth` and `auth-module` cannot drift apart.

## 3. File tickets

**From the command line:**

```bash
./bin/tkt new bug --title "Login button unresponsive on mobile" \
  --severity Critical --priority P1 --component Auth --labels regression,mobile \
  --description "Steps: open Safari, tap login. Expected: modal. Actual: nothing."
```

The type is the first argument (`bug`, `feature`, `task`, … from `types`) or `--type`. Other flags: `--assignee`, `--environment`, `--affected-version`, `--depends-on <ID>,…`, `--reporter`. Missing fields take the config's `defaults`. Values are matched case-insensitively and stored in the config's spelling; an unknown flag or value fails and lists the valid ones.

**As JSON on stdin** (best for long descriptions and scripts; quotes and newlines survive):

```bash
jq -n --arg d "$DESCRIPTION" '{title: "Login fails", component: "Auth", labels: "mobile", description: $d}' \
  | ./bin/tkt new bug --stdin --json
```

**In the browser:** `tkt serve` (§9), then **New ticket**.

**In Claude Code:** ask ("file a bug for this"). With the tkt skill (§13), Claude gathers the details from the conversation, asks only for what it cannot infer, and files the ticket.

New ticket ids look like `20261208-fb196e04`: the date and 8 random hex digits.

## 4. Read tickets

```bash
./bin/tkt list                                    # every ticket, by priority, then severity, then age
./bin/tkt list --status open,review --component Auth
./bin/tkt list --assignee ""                      # unassigned
./bin/tkt list --label mobile --severity Critical
./bin/tkt list --ready                            # claimable, unassigned, no conflict on status/assignee, every dependency done
./bin/tkt list --conflicted                       # fields changed differently on two branches (§6)
./bin/tkt list --unmerged                         # with changes not merged into this checkout yet

./bin/tkt show 20261208-fb196e04                  # fields, conflicts, unmerged changes, description, comments
./bin/tkt log 20261208-fb196e04                   # every change, oldest first: who, when, which branch
```

Every command takes `--json` (results on stdout, errors as JSON on stderr). Human-readable output may change between releases; scripts should use `--json`.

**The rendered view.** tkt also keeps a readable copy of every ticket at `.tickets/.view/<id>.md`, refreshed after every tkt write and by the git hooks. It is handy for `grep`, editors and agents that read files, but it is a cache: it can be stale, and it is not committed. Its header tells you the `rev` to act on (§7).

## 5. Change tickets

```bash
./bin/tkt update <ID> --status in-progress --assignee bob
./bin/tkt update <ID> --add-label regression --remove-label mobile
./bin/tkt update <ID> --labels regression,mobile          # replaces the whole list
./bin/tkt update <ID> --depends-on 20261208-0a1b2c3d       # replaces the whole list
./bin/tkt update <ID> --description "..." --if-rev 7       # the description always needs --if-rev
./bin/tkt comment <ID> "Narrowed down to Safari 17"        # or: --stdin
./bin/tkt update <ID> --status closed
```

Prefer `--add-label` / `--remove-label`: `--labels` sets the whole list as *you* last saw it, and would drop a label someone else added meanwhile.

**Claiming** is the "I'm on it" step, used mostly by agents:

```bash
./bin/tkt claim <ID>              # assigns you and moves it to workflow.claimed; fails (exit 3) if someone else has it
./bin/tkt release <ID>            # gives it back (unassigns, moves it to workflow.released)
./bin/tkt claim <ID> --from bob   # takes over bob's claim, only if bob still holds it
```

Claiming the same ticket twice is harmless. Which statuses can be claimed, and where claims move them, is set in `workflow` (§14).

## 6. Branches, worktrees and the live view

Each change is written as a new file in **the checkout where you ran tkt**. Commit those files like code (§8). Until then they exist only in that worktree, but every tkt command on the machine already sees them.

**What "live" includes:** every worktree of the repository, its local branches (checked out or not), and `origin`'s default branch. A branch that is merged or deleted stops contributing. Add `--branch` to `list`, `show` or `query` to see only what is in your current checkout.

**Unmerged changes (⎇).** If a ticket was changed on a branch that is not merged into your checkout, `show` lists those changes under "Not merged into this checkout yet", with the branch names, and `list --unmerged` finds them. When an agent closes a ticket on its branch, the ticket shows as `closed` live straight away, and becomes closed on `main` when the branch merges.

**Conflicts (⚠).** Within one machine, writes never conflict: each builds on everything before it. When histories from different machines meet (after a fetch or merge) and both changed the same field differently, tkt keeps both values, shows the latest, and flags the field as conflicted. Labels and comments from both sides are simply kept. To resolve a conflict, write the value you want:

```bash
./bin/tkt show <ID>                       # the Conflicts section lists each value, who wrote it, on which branch
./bin/tkt update <ID> --status review     # any new write to the field resolves it
```

A conflicted field never satisfies an `--if field=value` condition, so a conditional write cannot act on a value nobody agreed on.

## 7. Working concurrently

**Identify yourself.** Set `TKT_ACTOR` (for example `TKT_ACTOR=agent-3`) for every agent or session. It is recorded on every change and in the change feed. It defaults to `$USER`. With `require_actor: true` in the config, writes fail unless it is set.

**Conditional writes.** What you read is a snapshot. To act on it safely, name what you expect:

```bash
./bin/tkt update <ID> --status closed --if-rev 4                  # only if nothing changed since rev 4
./bin/tkt update <ID> --status review --if assignee=agent-3        # only if I still own it
./bin/tkt update <ID> --assignee alice --if "status=open|review,assignee="   # alternatives with |; empty = unset
```

Every ticket has a `rev` (shown by `show`, in `--json` output and in the `.view` file) that increases with every change to it. If a condition fails, nothing is written, the exit code is **3**, and the error lists the changes you missed:

```
Conflict: 20261208-fb196e04 is at rev 22, you expected rev 21.
Changes since then:
  rev 22: cli-user update severity="Minor"
```

Re-read, decide again, retry. Comments never conflict, so `tkt comment` needs no condition.

**The change feed** tells you what happened since you last looked:

```bash
./bin/tkt changes                          # recent changes, ending with a cursor
./bin/tkt changes --since 3f9a01c2:41      # everything after that cursor
./bin/tkt changes --since 3f9a01c2:41 --wait 30 --ticket <ID>   # block until something happens
```

Exit code **4** means the live index was rebuilt and the cursor is from before: re-read the tickets you care about and continue from the new cursor.

**Busy.** Writes take a short lock (tens of milliseconds). If it cannot be had within 15 s (`TKT_BUSY_TIMEOUT_MS`), tkt exits **5** without writing; retry.

| Exit code | Meaning |
|---|---|
| 0 | OK |
| 1 | Error (invalid value, unknown ticket, …) |
| 3 | Conflict: changed since you read it; nothing written |
| 4 | Change-feed cursor reset |
| 5 | Busy: the write lock was not acquired in time; nothing written |

## 8. Git workflow

Commit ticket changes **with the code they describe**, and always add the whole `.tickets` directory:

```bash
git add .tickets src/auth/login.ts
git commit -m "fix: login on Safari; close 20261208-fb196e04"
```

Ticket-only commits follow the convention `ticket: add <ID> — <title>` and `ticket: close <ID>`.

Ticket files never conflict in git: each change is a new file, so merges, rebases, cherry-picks and squashes all just work, even when the code conflicts.

**Do not lose uncommitted ticket changes.** `git clean`, `git stash -u`, `git reset --hard` (after `git add`) and `git worktree remove --force` delete new, uncommitted files, ticket changes included. Plain `git stash` and `git checkout -- .tickets` leave them alone. Never create, edit or delete files under `.tickets/<shard>/` by hand; always go through tkt.

## 9. Web interface

```bash
./bin/tkt serve                   # prints {"url": "http://127.0.0.1:PORT/", "pid": N}
./bin/tkt serve --port 8080
```

Open the printed URL. You get:
- a **board** with a column per status (drag a card to change its status) and a sortable **list**, both filtered by text, status (or *not done*), priority, severity, assignee, component, label, type, and conflicted or not-merged tickets;
- **reports** (§10): activity by day or by week, a summary, and the rest of `tkt report --list`, with their options above them. Ticket ids and titles link to the ticket, counts have bars so busy days stand out, the page updates live, and **Copy Markdown** copies the text `tkt report` prints;
- a **ticket page** where you can edit fields, labels, dependencies and the description, resolve conflicts ("Use this value"), read the full history and comment;
- a **New ticket** form;
- a **Go to ticket** box in the top bar, on every page: type words of a title or part of an id, then pick a ticket with the arrow keys and Enter, or click it. `/` puts the cursor there;
- **pins** (§11): a 📌 badge on every pinned ticket, a **Pinned** filter on the board and list, and in the top bar the number of pinned tickets not done yet (click it to list them);
- **workstreams** (§12): a **Workstreams** page with a card per story (status, summary, tickets' progress, latest journal entry), and a page per workstream: its state drawn whatever its shape, ticket ids shown with their live status, what changed since your last visit highlighted, the state's history, and the journal, newest first, filtered by kind, words and dates. Four renderings, switched at the top right: **Dashboard** (the default: summary tiles, then a main and a side column), **Tables**, **Outline** and **Generic**. A ticket's page says which workstreams it belongs to and which journal entries mention it, and **Go to** finds workstreams too;
- a **Live / Branch** switch (§6), and live updates as anyone changes tickets.

The browser tab is titled `tkt - <project name>` (from `project.name` in `.tickets/config.yml`), so you can tell several open boards apart.

Every edit is conditional on the rev the page showed. If someone changed the ticket meanwhile, nothing is saved, and the page says who changed what and reloads.

**Where web edits go.** They are written as uncommitted files in the checkout where `tkt serve` was started; the top bar shows how many. Start it in the checkout whose branch should carry them (usually the main one), and commit `.tickets` there.

**Access.** The server listens on 127.0.0.1 only and has no login. To use it from elsewhere, put an authenticating proxy in front of it (it works under any path prefix):
- `--allow-host tickets.example.com` accepts that host name (the proxy's public name); other names are refused, which blocks DNS-rebinding attacks.
- `--actor-header X-Remote-User` records each write as the user the proxy names in that header. The proxy must strip any copy of the header sent by the client.

**Theme.** The page follows your system's light or dark setting. `--theme dark` (or `light`) fixes it, and so does the environment variable `TKT_THEME=dark`; the flag wins if both are given. The dark theme uses minirex's colours, so tkt looks native in minirex copilot. A host that launches whatever `bin/tkt` a repository has should set `TKT_THEME` rather than pass the flag: a tkt from before this option ignores the variable, but would refuse the unknown flag and not start.

See [`limitations.md`](limitations.md) §12 for what the web interface does not do.

## 10. Queries and reports

```bash
./bin/tkt schema                  # tables, columns and this project's valid values: read before writing SQL
./bin/tkt query "SELECT id, title, severity FROM tickets WHERE status = 'open' ORDER BY priority"
./bin/tkt query "SELECT ticket_id, COUNT(*) FROM comments GROUP BY ticket_id" --branch
```

`query` runs read-only SQL over a snapshot of the live view (or of this checkout with `--branch`), built fresh each time. Tables: `tickets`, `comments` and `events` (every change). Lists such as `labels` are comma-joined text.

`query` also has `statuses`: the configured statuses in order, with `done = 1` for `workflow.done`.

**Reports** answer the usual questions in one command, the same for people and agents: Markdown by default, the rows of every table with `--json`, and the Reports page of the web interface (§9) shows the same thing.

```bash
./bin/tkt report --list                                  # every report and its options
./bin/tkt report --template activity                     # the last 14 days, one row per day
./bin/tkt report --template activity --by week --last 8  # the last 8 weeks
./bin/tkt report --template summary                      # by status and component; urgent and unassigned (the default)
./bin/tkt report --template weekly --days 7              # opened, closed, still to do
./bin/tkt report --template component --component Auth
./bin/tkt report --template activity --json              # {"sections": {"per_period": [rows], ...}, "markdown": ...}
```

`activity` is computed from the record of events, so "closed" means the status was set to a done status that day, by whom. Per day (or week) it counts tickets opened and closed, comments and tickets touched, lists where tickets moved (`in-progress 24, review 24, closed 10`) and who was active; then it lists the tickets closed and opened, and what each actor did. Days are in the local time of the machine running tkt. `--branch` counts only this checkout.

**Your own reports.** A report is two files in `.tickets/templates/`. A file with the name of a built-in report replaces it for this project.

`mytpl.sql`, with its parameters and named queries:
```sql
-- @param: component
-- @param: days = 30

-- @section: open_bugs
SELECT id, title, severity, assignee FROM tickets
WHERE type = 'Bug' AND component = '{{component}}' AND status NOT IN (SELECT name FROM statuses WHERE done)
ORDER BY priority;

-- @section: changed
SELECT id, title, status, updated_at FROM tickets
WHERE component = '{{component}}' AND date(updated_at, 'localtime') > date('now', 'localtime', '-' || '{{days}}' || ' days')
ORDER BY updated_at DESC;
```

`mytpl.md`, with placeholders:
```markdown
# {{project.name}} — Bugs in {{component}}
_{{date}}_

## Open bugs
{{open_bugs}}

## Changed in the last {{days}} days
{{changed}}
```

Then `./bin/tkt report --template mytpl --component Auth`. A parameter without a default (`component`) must be given; `days = 30` is a default, and because it is a number the value must be a whole number; `by = day | week` lists the choices, the first being the default. Built-in variables: `{{date}}`, `{{project.name}}`, `{{project.repo}}`. Every `--flag value` you pass is available as `{{flag}}` in both files; declared parameters are checked and get their defaults, and the web page shows a control for each (a choice list for choices, and for parameters named after a field such as `component`, its configured values). In SQL, single quotes in values are escaped, so put placeholders inside `'...'`. A section placeholder on a line of its own becomes a table on the web page; the first `# ` line is the report's title.

## 11. Pins

While you work on one thing, others come up: an agent finds a bug and files it, you notice odd behaviour, a ticket turns out to matter later. **Pin** the ones you don't want to lose track of, and ask for them when the current task is done.

```bash
./bin/tkt pin <ID> --note "check after the auth refactor"   # to your list
./bin/tkt pin <ID> <ID> --to payments                       # to a named list
./bin/tkt pins                                              # every list, the most recently changed first
./bin/tkt pins payments                                     # one list
./bin/tkt unpin <ID>                                        # from every list (--from payments: from one)
./bin/tkt unpin --done                                      # unpin the pinned tickets that are now done
```

**In Claude Code** you don't need the commands. Say "pin that", or "pin it under payments, I want to check it after the release"; later, in the same session or a new one, ask "what's pinned?". The skill pins only when you ask, puts your reason in the note, and answers "what's pinned?" with what is still open and what is done.

- **Lists.** Without `--to`, a pin goes to the list named after the actor (`TKT_ACTOR`, else `$USER`): your list, or a session's own if each session runs with its own `TKT_ACTOR`. Name a list with `--to` for a topic. `tkt pins` shows every list, the most recently changed first; in each, the tickets not done come first, then the latest pinned.
- **Done tickets stay** (marked done) until you unpin them, so you can see how things ended. Pinning a pinned ticket again only changes its note.
- **In the web interface** each pinned ticket has a 📌 badge with its list (hover for the note; the ticket page shows it), the board and list have a **Pinned** filter, and the top bar shows how many pinned tickets are not done yet: click it to list them. It updates as soon as an agent pins something. The web interface shows pins; pinning and unpinning go through tkt or the agent.
- **Where they live.** Pins are working memory, not ticket state: they don't change the ticket, its `rev` or its history, and there is nothing to commit. They are kept in `.git/tkt/_tickets.pins.jsonl`, so every worktree of the clone sees the same pins, and `tkt sync --rebuild` keeps them. Other machines and clones don't see them, and deleting `.git/tkt/` (or the clone) loses them. In SQL they are the `pins` table (`tkt schema`).

## 12. Workstreams and journals

A ticket is one piece of work; a larger story (a feature in phases, a migration, an investigation) has more: a goal, phases, decisions and why, test plans and results, the tickets that belong to it, what comes next. While an agent works, that context lives in its session and is lost when the session ends. A **workstream** keeps it in the repository: a short **state** (where the story stands now), a **ticket set** (with live progress), and a numbered **journal** (what happened, step by step). Agents write it as they work; you and the next session read it in seconds.

```bash
./bin/tkt ws                                   # every workstream not done: status, tickets' progress, last update
./bin/tkt ws auth                              # one: state, tickets, conflicts, latest journal headlines
./bin/tkt ws auth --section phases.p3          # one part of the state
./bin/tkt ws auth --log --since 2026-12-27     # what changed in the state
./bin/tkt journal auth --last 10               # headlines, oldest first
./bin/tkt journal auth 14..17                  # whole entries
./bin/tkt journal auth --kind test-run --grep "refresh token" --since 2026-12-01
./bin/tkt record auth --stdin <<'JSON'         # one write: an entry, a state patch, tickets
{"entry": {"kind": "step", "title": "p2: refresh tokens done", "commit": "9b1c2d3"},
 "state": {"phases": {"p2": {"status": "done"}}, "next": ["Start p3: SSO"]}}
JSON
./bin/tkt new bug --title "..." --ws auth      # file a ticket and add it to the workstream
```

**In Claude Code** you don't need the commands: "start a workstream for the auth work", "keep the auth workstream up to date as you go", "where does auth stand?", "what did we decide about token storage?". To make agents keep workstreams without being asked, say so in your `CLAUDE.md` (for example "Every session works on one workstream, named by the user; record each step"). The skill teaches the tool, not when to use it.

- **The state is free-form JSON**, shaped by whoever writes it. Only `title` (required), `status` (one word; `done` and `dropped` hide it from `tkt ws`), `summary` and `shape` are reserved. A write is a JSON merge patch: objects merge, arrays and values replace, `null` deletes. Collections that change one item at a time are best kept as objects keyed by name (`"phases": {"p3": {...}}`), so that two sessions changing different items never conflict.
- **The journal is append-only.** Each entry gets the next number, also when several sessions write at once. An entry has a `title`, optionally a `kind` (the agent's label for its shape: `step`, `decision`, `test-run`…) and anything else. `tkt journal auth --kinds` lists the kinds in use with their keys. Mistakes are corrected by a later entry.
- **Shapes** let you standardise workstreams where you want it, without taking the agent's freedom elsewhere. tkt has three built-in starter shapes: `feature` (goal, phases, decisions, tests, docs, next), `investigation` (question, hypotheses, findings, next) and `migration` (from, to, steps, rollback, next): `tkt ws --shapes`, `tkt ws --shape feature`. A workstream follows one when its state says `"shape": "feature"`. Your own go in `.tickets/shapes/<name>.json` and are committed with the repository (a built-in name replaces the built-in; `default.json` applies to every workstream that names no shape). A shape lists required keys and types (JSON Schema), entry kinds, examples, and how strictly tkt checks it: `guide` (shown to agents only), `warn` (problems come back as warnings), or `enforce` (a write that breaks the shape is refused). Keys a shape doesn't name stay free. Shapes exist only in the repository, never in your home directory, so everyone who clones it gets the same rules. The built-in ones ship inside tkt: nothing to install, and they improve when tkt does. To start your own from one, `tkt ws --shape feature > .tickets/shapes/feature.json` and edit it (your copy then replaces the built-in here). The format: `.claude/skills/tkt/reference.md`, "Shapes".
- **How the page draws a workstream.** The state is free-form, so the Dashboard, Tables and Outline views guess what each part is: status words become coloured pills (done green, in-progress blue, blocked or failed red, dropped struck through), results like "176 pass, 0 fail" a ✓/✗ badge, a set of like objects (phases, decisions, tests) one line or row per item, `next` a checklist, `docs` a row of links. A shape can say instead, in its `display` block: how to draw each section (`steps`, `list`, `table`, `checklist`, `bullets`, `links`, `fields`, `text`), which item key is the headline and which the status, which column it goes in, its own status words, and a colour per journal kind. The built-in shapes have one. **Generic** draws every object as labelled rows, without guessing.
- **Size.** A workstream is a summary for someone with two minutes, not a document. tkt warns when the state passes 8 KB or an entry 4 KB, and refuses 64 KB / 32 KB. Link to documents, ticket ids and journal entries instead of copying them.
- **Concurrency.** As with tickets, writes from every session on the machine land and see each other at once (the live view). After histories from two machines merge, a part of the state both changed differently is marked conflicted (`tkt ws auth` lists both values); writing it again resolves it.
- **Where it lives.** `.tickets/ws/`, as event files like tickets': commit them with the code (`git add .tickets`). In SQL: tables `workstreams`, `workstream_tickets` and `journal` (`tkt schema`). The report `tkt report --template workstreams` lists active workstreams and recent journal entries.
- **In the web interface** (§9) workstreams are shown, not edited: people steer through the agent. Your choice of rendering is remembered in the browser.
- **MCP (optional).** For MCP clients, `tkt mcp` (stdio) and `tkt serve` (`/api/mcp`) offer two tools, `record` and `read`, with the same arguments as the commands. `tkt init` doesn't set this up: add `{"mcpServers": {"tkt": {"command": "bin/tkt", "args": ["mcp"]}}}` to `.mcp.json` if you want it. Claude Code doesn't need it; the skill uses the commands.

## 13. Claude Code

`tkt init` installs a Claude Code **skill** in `.claude/skills/tkt/` (`SKILL.md`, plus `reference.md` with every flag, the JSON shapes and the config keys). Commit it: everyone who works in the repository, and every agent's worktree, then gets it. Claude loads it whenever tickets come up, or when you type `/tkt`.

The skill teaches Claude **the tool**: the commands, conditional writes and exit codes, the live view and branches, committing, and the gotchas and limits (never edit `.tickets/` by hand, `--labels` replaces the whole list, every change bumps `rev`, no lock across machines, and so on). It deliberately does **not** define a workflow: when to claim, what each status means, who works on what and when to commit are up to you. Put those rules in your project's `CLAUDE.md`, or in the instructions your agent factory gives each agent (see the instruction card in [`factory-contract.md`](factory-contract.md) §13). Without such rules, the skill tells Claude to change tickets only when asked, and to ask before committing.

Typical requests: "what's open and critical?", "file a bug for this", "close 20261208-fb196e04", "what happened on the auth ticket?", "weekly report", "pin that", "what's pinned?", "start a workstream for the auth work", "where does auth stand?".

**Keeping it current.** The skill is built into the binary. After upgrading tkt, run `tkt migrate`: it replaces the skill files with the new version's (review with `git diff .claude/skills/tkt`). If you customise the skill, `init` keeps your copy, but `migrate` replaces it, so keep project-specific rules in `CLAUDE.md` instead.

**Permissions.** The skill does not grant tool permissions, so Claude Code may ask before each `tkt` command. To allow them, add a rule such as `Bash(./bin/tkt:*)` to your Claude Code permission settings.

## 14. Config reference

`.tickets/config.yml`:

```yaml
project:
  name: my-project          # shown in reports and the web interface
  repo: owner/my-project

team: [alice, bob]          # offered as assignees (any actor name is accepted)

components: [Frontend, Backend, API, Auth]
labels: [regression, performance, security]
environments: [Production, Staging, Dev, Local]
severities: [Blocker, Critical, Major, Minor, Trivial]
priorities: [P0, P1, P2, P3]          # list order is sort order: first = most urgent
types: [Bug, Feature, Task]
statuses: [open, in-progress, review, closed, wontfix]   # board columns, in this order

defaults:                   # used by tkt new and the web form
  severity: Major
  priority: P2
  environment: Dev
  type: Bug

workflow:
  claimable: [open]         # statuses tkt claim accepts and list --ready offers
  claimed: in-progress      # status after a claim
  released: open            # status after a release
  done: [closed, wontfix]   # statuses that satisfy a dependency
  require_actor: false      # true: writes fail unless TKT_ACTOR is set (recommended for agents)
```

Check everything against the config with:

```bash
./bin/tkt config validate
```

It checks the config itself, every event file, and the current value of every ticket. It exits non-zero on errors, so it can run in CI. After you remove a value from the config, old tickets keep it; `validate` lists them so you can update them.

`./bin/tkt config get components` prints one config value; `./bin/tkt config dump` prints it all as JSON.

## 15. How tickets are stored

```
.tickets/
  config.yml                committed
  templates/                committed: your own report templates (§10)
  4/                        a shard: one hex digit derived from the ticket id
    20261208-fb196e04/      one directory per ticket
      20261208T165301.120Z-alice-1f2e3d4c.md     one immutable file per change
      20261208T170512.004Z-agent_1-9a8b7c6d.md
  .view/                    not committed: the rendered view (§4)
```

An event file is a short frontmatter block (the operation, the actor, the previous events it builds on, the fields it sets) followed by the description or comment text:

```markdown
---
op: comment
actor: alice
parents: [20261208T165301.120Z-alice-1f2e3d4c]
---

Reproduced on Chrome Android too.
```

The current state of a ticket is computed from its events. A small index (`<git dir>/tkt/`, never committed) makes that fast and provides the write lock and the change feed. It is disposable: tkt keeps it in sync automatically, and `tkt sync --rebuild` recreates it. The pins (§11) are kept next to it, in `_tickets.pins.jsonl`: `sync --rebuild` leaves them alone, but deleting the directory loses them.

## 16. Upgrading tkt (and from tkt v1)

After replacing the binary with a newer tkt, run `tkt migrate`. It is idempotent and does whatever this version needs:
- converts tkt v1 ticket files, if any (below);
- replaces `.claude/skills/tkt/` with this version's skill;
- removes the `/tkt` and `/bug` commands of earlier versions from `.claude/commands/` (recognised by their first line; anything else there is left alone, and a copy goes into the backup). Copies in `~/.claude/commands/` are reported, not touched: delete them yourself, as they clash with the skill;
- installs the git hooks.

```bash
./bin/tkt migrate --dry-run       # what would happen
./bin/tkt migrate                 # do it; keeps a backup in <git dir>/tkt/v1-backup/
git add .tickets .claude && git commit -m "tkt: migrate to v2"
```

tkt v1 kept one markdown file per ticket (`.tickets/<n>/<ID>.md`). tkt v2 refuses to run while such files exist.

Each v1 ticket becomes a creation event recorded as its reporter at its original time, plus one event per comment. The old files are removed (the backup stays local). Migration is idempotent. If a branch still changes a v1 file after the migration, merging it gives a modify/delete conflict: keep the v1 file (`git add` it), run `tkt migrate` again, and commit. Upgrade tkt on every machine and in every agent together: v1 cannot read v2 tickets.
