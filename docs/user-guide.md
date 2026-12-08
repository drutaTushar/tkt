# tkt — User Guide

`tkt` is a git-native ticket system for small-to-medium projects. Tickets are markdown files that live in your repository alongside your code, travel in git commits, and are queryable through a CLI and Claude Code skills.

---

## Dependencies

Before installing, ensure these are available on your system:

| Dependency | Purpose | Install |
|---|---|---|
| `yad` | GUI form for filing tickets interactively | `sudo apt install yad` |
| `jq` | JSON processing (used internally by some scripts) | `sudo apt install jq` |
| `git` | Repository detection and commit workflow | pre-installed on most systems |

The `tkt` binary is self-contained — it includes its own runtime (Bun). No Node.js, no npm, no additional packages required after installation.

---

## Installation

### From the installer zip

```bash
unzip tkt-installer.zip -d tkt-installer
cd your-project
bash /path/to/tkt-installer/install.sh
```

The installer:
1. Copies `bin/tkt` into your project
2. Creates `.tickets/` with a starter `config.yml`
3. Copies report templates into `.tickets/templates/`
4. Installs Claude Code skill files — into `~/.claude/commands/` if present, otherwise into `.claude/commands/` locally

### First thing to do after install

Edit `.tickets/config.yml` to reflect your project:

```yaml
project:
  name: my-project
  repo: owner/my-project

team:
  - alice
  - bob

components:
  - Frontend
  - Backend
  - Auth
  - API

labels:
  - regression
  - performance
  - security
```

Every field in this file drives the yad form dropdowns and validates ticket data. If a component name is not in this list, `tkt` will reject it. This prevents the `auth` vs `Auth` vs `auth-module` drift that makes ticket systems useless over time.

---

## Filing tickets

### Via GUI (recommended for humans)

If you have Claude Code:
```
/bug
```

Or directly from the terminal:
```bash
./bin/tkt new
```

A yad form opens with dropdowns populated from your `config.yml`. Fill in the fields and click OK. The ticket is saved automatically.

### Via CLI flags (good for scripting or Claude)

```bash
./bin/tkt new bug \
  --title "Login button unresponsive on mobile" \
  --severity Critical \
  --priority P1 \
  --component Auth \
  --labels "regression,mobile" \
  --description "Steps: open Safari, tap login. Expected: modal. Actual: nothing."
```

Valid values for `--severity`, `--priority`, `--component`, `--type`, `--environment` all come from `.tickets/config.yml`.

---

## Ticket IDs and storage

Tickets are stored as markdown files with YAML frontmatter:

```
.tickets/
  4/                         ← shard directory (0–9)
    20260426-7a23.md
  7/
    20260503-b1f9.md
  templates/
    summary.sql + summary.md
    weekly.sql + weekly.md
    component.sql + component.md
```

**ID format:** `YYYYMMDD-XXXX` — the date the ticket was filed plus 4 random hex characters.

**Sharding:** The shard directory (0–9) is derived from `minute_of_hour % 10` at the moment of creation. This distributes tickets evenly regardless of how many are filed on the same day, since the minute within the hour is effectively random from a human behavior standpoint.

**Finding a ticket:** `tkt show 20260426-7a23` scans the 10 shard directories — at most 10 filesystem checks, takes microseconds.

### Markdown format

Each ticket is a plain markdown file with YAML frontmatter:

```markdown
---
id: 20260426-7a23
title: Login button unresponsive on mobile
type: Bug
status: open
severity: Critical
priority: P1
component: Auth
labels: [regression, mobile]
reporter: alice
assignee: bob
reproducible: true
repro_rate: 90
environment: Production
affected_version: "2.3.1"
date_observed: 2026-04-26
created_at: 2026-04-26T14:23:11.000Z
updated_at: 2026-04-26T14:23:11.000Z
rev: 2
---

## Steps to reproduce
1. Open Safari on iOS 17
2. Tap the login button

## Expected
Login modal opens.

## Actual
No response. No console errors.

---
### Comment — bob — 2026-04-26T15:00:00.000Z

Reproduced on Chrome Android 114 as well.
```

`rev` counts writes: every `tkt` change increments it (see [Working concurrently](#working-concurrently)). Frontmatter keys `tkt` does not know are preserved, so you can add your own fields. Description and comment text may contain anything — `---` rules, headings, even a pasted ticket. A content line that starts with `### Comment — ` is stored with a leading `\` so it can never be mistaken for a real comment.

Because tickets are plain markdown, they:
- Render in GitHub and GitLab automatically
- Diff cleanly in pull requests
- Are searchable with `grep` and `rg`
- Are readable by any AI agent without any tooling

---

## Viewing and managing tickets

```bash
# List all open tickets
./bin/tkt list --status open

# Filter by multiple fields
./bin/tkt list --status open --severity Critical --component Auth

# Show full ticket
./bin/tkt show 20260426-7a23

# Update fields
./bin/tkt update 20260426-7a23 --status in-progress --assignee bob
./bin/tkt update 20260426-7a23 --labels regression,mobile

# Rewrite the description (must name the rev you read — see below)
./bin/tkt update 20260426-7a23 --description "..." --if-rev 3

# Add a comment
./bin/tkt comment 20260426-7a23 "Narrowed down to Safari 17 only"

# Close a ticket
./bin/tkt update 20260426-7a23 --status closed
```

Valid values for `--status`, `--severity`, `--priority`, `--component`, `--type`, `--environment` and `--labels` are enforced against `config.yml` on both `new` and `update` (matching is case-insensitive; the config spelling is stored). Unknown flags are rejected, so a typo like `--sevrity` fails instead of silently using the default.

---

## Working concurrently

Several people, Claude sessions or agents can use `tkt` on the same checkout at once.

**What tkt guarantees**
- **No partial reads.** Ticket files are replaced atomically (temp file + rename). A plain `cat` or an agent's `Read` always sees a complete version.
- **No lost writes.** Writes take a short exclusive lock, so two comments added at the same moment both land.
- **Stale writes are rejected, never silently applied** — if you ask for it (below).
- **The index never lags the files.** Every command picks up `git pull`, branch switches, hand edits and deleted files before answering.

**Identify yourself.** Set `TKT_ACTOR` (e.g. `TKT_ACTOR=agent-3`). It is used as comment author, default reporter, and in the change feed. It defaults to `$USER`.

**Conditional writes.** An agent's knowledge of a ticket is a snapshot from when it read it. To act on that snapshot safely:

```bash
# Only if nobody changed the ticket since I read rev 4
./bin/tkt update 20260426-7a23 --status closed --if-rev 4

# Only if these fields still hold — a claim that exactly one agent can win
./bin/tkt update 20260426-7a23 --status in-progress --assignee agent-3 --if status=open,assignee=
```

If the condition fails, nothing is written, the exit code is **3**, and the error lists what changed:

```
Conflict: 20260426-7a23 is at rev 6, you expected rev 4.
Changes since rev 4:
  rev 5 by agent-1: comment "Narrowed down to Safari 17"
  rev 6 by bob: status: "open" → "review"
Re-read with: tkt show 20260426-7a23   then retry with --if-rev 6
```

Comments are append-only and never conflict, so `tkt comment` needs no condition. `--description` always requires `--if-rev`.

**Change feed.** Catch up on what others did instead of re-reading everything:

```bash
./bin/tkt changes                      # recent changes + a cursor
./bin/tkt changes --since 3f9a01c2:41  # everything after that cursor
./bin/tkt changes --ticket 20260426-7a23 --json
```

Each run ends with `cursor: <epoch>:<seq>`. If `tickets.db` was deleted or rebuilt, an old cursor gives exit code **4**: re-read the tickets you care about and continue from the new cursor. Changes made outside `tkt` (git, editors) appear as `changed outside tkt`.

**Don't edit ticket files by hand while agents are working.** Direct edits bypass the lock and do not bump `rev`, so a conditional write cannot detect them.

**Scope:** these guarantees hold within one checkout. Separate clones or git worktrees each have their own `.tickets/` and their own lock. Coordinating across them is an open design question.

**Exit codes:** `0` ok · `1` error · `3` conflict · `4` change-feed cursor reset.

---

## Querying

`tkt` maintains a SQLite database (`.tickets/tickets.db`) as a query index. The markdown files are always the source of truth. Every command first re-indexes any files that changed, so the index stays current. `tkt query` is read-only.

```bash
# Raw SQL query
./bin/tkt query "SELECT id, title, severity FROM tickets WHERE status = 'open' ORDER BY priority"

# Print the full schema with valid enum values (useful before writing queries)
./bin/tkt schema

# Force a full re-index (normally unnecessary)
./bin/tkt sync
```

The database is gitignored. If it is missing, corrupt, or from an older `tkt` version, it is recreated automatically.

---

## Reports

Reports are generated from paired `.sql` + `.md` template files in `.tickets/templates/`.

```bash
# Built-in templates
./bin/tkt report --template summary
./bin/tkt report --template weekly
./bin/tkt report --template component --component Auth
```

Output is markdown printed to stdout — pipe it to a file, paste it into a PR description, or display it in Claude.

### Custom reports

Create two files in `.tickets/templates/`:

**`mytpl.sql`** — named SQL sections:
```sql
-- @section: open_bugs
SELECT id, title, severity, assignee
FROM tickets
WHERE status = 'open' AND type = 'Bug'
ORDER BY priority;

-- @section: by_assignee
SELECT assignee, COUNT(*) as count
FROM tickets
WHERE status = 'open'
GROUP BY assignee;
```

**`mytpl.md`** — markdown skeleton with placeholders:
```markdown
# {{project.name}} — Bug Report
_{{date}}_

## Open Bugs
{{open_bugs}}

## By Assignee
{{by_assignee}}
```

Run it:
```bash
./bin/tkt report --template mytpl
```

**Built-in variables:** `{{date}}`, `{{project.name}}`, `{{project.repo}}`  
**Flag passthrough:** any `--flag value` you pass to `tkt report` is available as `{{flag}}` in both files. The `component` template uses this: `WHERE component = '{{component}}'`. In the SQL file, single quotes in values are escaped, so place placeholders inside `'...'` string literals.

---

## Git workflow

Tickets are committed alongside the code that causes or fixes them.

```bash
# After filing a new ticket
git add .tickets/<shard>/<id>.md
git commit -m "ticket: add 20260426-7a23 — login button unresponsive"

# After closing a ticket
git add .tickets/<shard>/<id>.md
git commit -m "ticket: close 20260426-7a23"

# Never commit the database
# (.tickets/.gitignore already excludes tickets.db)
```

---

## Claude Code integration

### Skills installed by the installer

**`/bug`** — opens the yad GUI form, saves the ticket, offers to commit.

**`/tkt`** — full ticket operations: query, update, report. Includes typical workflows so Claude knows how to respond to natural language requests like "what's open and critical?" or "close the auth bug."

### What Claude can do autonomously

Because `tkt` outputs markdown and accepts plain flags, Claude can:

- File tickets without the GUI: `./bin/tkt new bug --title "..." --severity Major ...`
- Query the state of the project: `./bin/tkt query "SELECT ..."`
- Generate reports: `./bin/tkt report --template summary`
- Update and comment on tickets: `./bin/tkt update <id> --status closed`
- Read any ticket directly: `Read .tickets/<shard>/<id>.md`

Before writing any SQL query, Claude should run `./bin/tkt schema` to get the exact column names and valid enum values for this project.

### Proactive ticket filing

Claude is configured (via `CLAUDE.md`) to suggest filing a ticket when it:
- Discovers a bug while reading or modifying code
- Sees a failing test with no corresponding ticket
- Notices a TODO/FIXME comment referencing an unfiled problem

---

## Config reference

`.tickets/config.yml` controls everything project-specific:

```yaml
project:
  name: string          # shown in report headers
  repo: string          # owner/repo

team: [string]          # valid reporter and assignee values

components: [string]    # dropdown in form, validated on write
labels: [string]        # validated on write
environments: [string]  # dropdown in form
severities: [string]    # dropdown in form
priorities: [string]    # dropdown in form
types: [string]         # dropdown in form
statuses: [string]      # validated on update

defaults:
  severity: string      # pre-selected in form
  priority: string
  environment: string
  type: string
```

Validate all existing tickets against the current config:
```bash
./bin/tkt config validate
```

This checks every ticket file for invalid values, unparseable frontmatter, duplicate ids, and file names that don't match the id. It exits non-zero on errors, so you can run it in CI after editing config to catch drift.
