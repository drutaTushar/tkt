# tkt reference

Companion to [SKILL.md](SKILL.md). `tkt help` prints the same command list for the installed version; `tkt version --json` reports the version and the JSON contract number (`"contract": 1`).

## Commands

Every command takes `--json`: results as JSON on stdout, errors as JSON on stderr.

| Command | What it does |
|---|---|
| `tkt init` | Set up `.tickets/` (config, `.gitignore`, git hooks, this skill). Safe to run again; never overwrites a changed config or skill. |
| `tkt new [type] --title "..." [field flags]` | File a ticket. |
| `tkt new [type] --stdin` | File a ticket from a JSON object on stdin. |
| `tkt list [filters]` | List tickets, by priority, then severity, then age. |
| `tkt show <ID> [--branch]` | One ticket. |
| `tkt log <ID>` | Every change, oldest first. |
| `tkt update <ID> [field flags] [--if-rev N] [--if f=v,...]` | Change fields. |
| `tkt comment <ID> <text>` / `tkt comment <ID> --stdin` | Add a comment (never conflicts). |
| `tkt claim <ID> [--from <actor>] [--if-rev N]` | Assign to yourself and move to `workflow.claimed`. |
| `tkt release <ID> [--from <actor>]` | Unassign and move to `workflow.released`. |
| `tkt pin <ID>... [--to <list>] [--note "why"]` | Pin tickets to a list (default: your actor name). Again: only the note changes. Result: `{ list, pinned: [ids], unchanged: [ids] }`. |
| `tkt unpin <ID>... [--from <list>]` / `tkt unpin --done [--from <list>]` | Unpin from every list (or one); `--done`: the pinned tickets now done. Result: `{ unpinned: [{list, id}], not_pinned: [ids] }`. |
| `tkt pins [<list>]` | The pin lists, most recently changed first (JSON shape below). |
| `tkt changes [--since <cursor>] [--wait <s>] [--ticket <ID>] [--limit N]` | Change feed. |
| `tkt sync [--rebuild] [--quiet]` | Refresh the index and the rendered view now (normally automatic). `--rebuild` recreates the index and resets the feed. |
| `tkt query "<SQL>" [--branch]` | Read-only SQL over a snapshot. |
| `tkt report [--template <name>] [--<param> value ...] [--branch]` | A report: Markdown, or every table's rows with `--json`. Built in: `activity` (`--by day\|week --last N`), `summary` (default), `weekly` (`--days N`), `component` (`--component X`). |
| `tkt report --list` | Every report (built-in and the project's own) with its parameters. |
| `tkt schema` | SQL tables and this project's valid values. |
| `tkt config validate` / `config get <key>` / `config dump` | Check everything against the config / print config values. |
| `tkt migrate [--dry-run]` | Convert tkt v1 ticket files; update this skill and the git hooks. |
| `tkt serve [--port N] [--allow-host NAME]... [--actor-header NAME] [--theme auto\|light\|dark]` | Web interface on 127.0.0.1; prints `{"url","pid"}`. |
| `tkt version` | Versions of tkt, the JSON contract and the index. |

### Field flags (`new` and `update`)

Both: `--title`, `--type`, `--severity`, `--priority`, `--component`, `--assignee`, `--reporter`, `--environment`, `--affected-version`, `--reproducible`, `--repro-rate`, `--date-observed`, `--screenshot`, `--logfile`, `--labels a,b`, `--depends-on <ID>,<ID>`, `--description`.
`update` also: `--status`, `--add-label x`, `--remove-label y` (repeatable, or comma-separated). New tickets always start as `open`.
`new` also accepts the short forms `--env`, `--version`, `--date`, `--log-file`.

- An empty value clears a field: `--assignee ""`.
- `--labels` and `--depends-on` replace the whole list.
- `--description` on `update` requires `--if-rev`.
- `new --stdin` takes the same keys with underscores (`affected_version`, `depends_on`); lists may be JSON arrays or comma-separated strings.
- Unknown flags are rejected, so a typo never silently does nothing.

### List filters

`--status a,b`, `--severity`, `--priority`, `--component`, `--type`, `--assignee` (`""` = unassigned), `--reporter`, `--env`, `--label`, `--ready`, `--conflicted`, `--unmerged`, `--branch`. Comma-separated values mean "any of".

### Conditions

- `--if-rev N`: the ticket must still be at rev N.
- `--if field=value[,field=value...]`: each field must have that value now; `a|b` accepts either; `field=` means empty. A conflicted field never matches.
- Both may be combined. They are checked under the write lock, against the live view.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Error (invalid input, not found, invalid config) |
| 3 | Conflict: a condition failed; nothing written; the error's `changes` lists what you missed |
| 4 | Change-feed cursor reset (index rebuilt) |
| 5 | Busy: write lock not acquired within `TKT_BUSY_TIMEOUT_MS` (default 15000); nothing written |

## Environment

| Variable | Meaning |
|---|---|
| `TKT_ACTOR` | Name recorded on every change (default `$USER`); normalised to lowercase `[a-z0-9._-]`, at most 32 characters |
| `TKT_BUSY_TIMEOUT_MS` | How long a write waits for the lock before exit 5 |
| `TKT_THEME` | `tkt serve`'s theme when `--theme` is not given: `auto` (follow the system), `light`, `dark` |

## JSON shapes (contract 1)

Ignore fields you don't know; new ones may be added.

**Ticket** (`show --json`):
```json
{
  "id": "20261208-0a1b2c3d", "rev": 18, "scope": "live",
  "fields": { "title": "Login fails on Safari", "status": "in-progress", "assignee": "agent-7",
              "priority": "P1", "description": "Steps: ..." },
  "sets": { "labels": ["ui"], "depends_on": ["20261207-77aa01bc"] },
  "reporter": "tushar", "created_at": "2026-12-08T06:10:02.017Z", "updated_at": "2026-12-08T07:41:55.120Z",
  "written_by": { "status": { "event": "...", "actor": "agent-7", "at": "...", "branches": ["agent-7"], "here": false } },
  "conflicts": { "assignee": [ { "value": "agent-7", "actor": "agent-7", "event": "...", "branches": ["main"] },
                               { "value": "agent-9", "actor": "agent-9", "event": "...", "branches": ["origin/main"] } ] },
  "comments": [ { "event": "...", "actor": "agent-7", "at": "...", "body": "Repro confirmed.", "branches": ["agent-7"], "here": false } ],
  "warnings": []
}
```
- `written_by.<field>.here: false`: the latest value of that field comes from a branch not merged into this checkout.
- `conflicts.<field>`: every concurrent value; the first is the one shown in `fields`.

**List item** (`list --json`, an array): `{ id, rev, fields (no description), sets, conflicts: [field, ...], unmerged, created_at, updated_at }`.

**Write result** (every write): `{ "id", "rev", "event", "path", "changed" }`. `changed: false` and `event: null` when nothing needed writing. `path` is the new event file.

**Error** (stderr): `{ "error": "...", "code": 3, "changes": [ { "rev": 19, "actor": "bob", "op": "comment", "summary": "..." } ] }`.

**Changes page** (`changes --json`): `{ "cursor": "9f3a1c2e:1840", "reset": false, "rows": [ { "seq", "at", "ticket", "event", "kind": "add"|"remove", "actor", "op", "branch" } ] }`. `remove` means an event left the live view (discarded, or its branch was deleted). Rows are hints: re-read before acting.

**Log entry** (`log --json`, an array, oldest first): `{ event, at, actor, op, parents, set, add, remove, body, branches, here }`.

**Pin lists** (`pins --json`, an array, most recently changed first): `[ { "list": "payments", "updated_at", "tickets": [ { "list", "id", "note", "pinned_by", "pinned_at", "done": false, "ticket": <list item> | null } ] } ]`. In each list the tickets not done come first, then the most recently pinned. `ticket` is `null` when the ticket is not in the live view.

**Report** (`report --json`): `{ "template", "source": "built-in"|"project", "title", "scope", "generated_at", "params": [ { "name", "default", "choices", "value" } ], "sections": { "<name>": [ row, ... ] }, "layout": [ {"text"} | {"section"} ], "markdown" }`. Rows are objects keyed by the section's column names. For `activity`: `per_period` (`day` or `week`, `opened`, `closed`, `comments`, `tickets`, `moved_to`, `actors`; newest first, quiet days included), `closed` and `opened` (one row per ticket event, newest first, with local times), `by_actor`. Days are in the local time zone.

## Config (`.tickets/config.yml`)

| Key | Meaning |
|---|---|
| `project.name`, `project.repo` | Shown in reports and the web interface |
| `team` | Offered as assignees (any actor name is accepted) |
| `components`, `labels`, `environments`, `severities`, `priorities`, `types`, `statuses` | Valid values. List order is sort order (first priority = most urgent); `statuses` order is the board's column order |
| `defaults.severity`, `.priority`, `.environment`, `.type` | Used by `tkt new` |
| `workflow.claimable` | Statuses `claim` accepts and `list --ready` offers |
| `workflow.claimed` / `workflow.released` | Status after a claim / a release |
| `workflow.done` | Statuses that satisfy a dependency (`depends_on`) |
| `workflow.require_actor` | `true`: writes fail unless `TKT_ACTOR` is set |

## SQL (`tkt query`, `tkt report`)

A fresh in-memory snapshot of the live view (or of this checkout with `--branch`) on every run; read-only. `tkt schema` prints the exact DDL and valid values.

- `tickets`: one row per ticket. Columns: the fields (`id, title, type, status, severity, priority, component, assignee, reporter, environment, affected_version, ...`), `labels` and `depends_on` (comma-joined), `description`, `created_at`, `updated_at`, `rev`, `conflicts` (comma-joined field names), `branches`, `unmerged` (0/1).
- `comments`: `ticket_id, author, body, created_at, event`.
- `events`: every change: `event, ticket_id, at, actor, op, sets, adds, removes, body, body_is, branches`. A status change is `json_extract(sets, '$.status')`; `at` is UTC (`date(at, 'localtime')` for the local day).
- `statuses`: `name, position, done` (config order; `done = 1` for `workflow.done`).
- `pins`: `list, ticket_id, note, pinned_by, pinned_at` (every list; join `pins.ticket_id = tickets.id`).

Report templates: a project's own go in `.tickets/templates/` (a name of a built-in one replaces it). `<name>.sql` declares parameters (`-- @param: component`, `-- @param: days = 7`, `-- @param: by = day | week`) and then `-- @section: name` queries; `<name>.md` uses `{{name}}` for each result table, plus `{{date}}`, `{{project.name}}`, `{{project.repo}}`, and `{{flag}}` for every parameter or `--flag value` (quote-escaped inside SQL, so put it inside `'...'`).

## Files

| Path | What it is |
|---|---|
| `.tickets/<shard>/<ID>/<event>.md` | Event files: the record. Committed. Written only by tkt, never changed. |
| `.tickets/.view/<ID>.md` | Rendered current state. Not committed. Read-only cache. |
| `.tickets/config.yml` | Project config. Committed. |
| `.tickets/templates/` | The project's own report templates (the built-in ones are in tkt). Committed. |
| `.claude/skills/tkt/` | This skill. Committed. Installed by `tkt init`, updated by `tkt migrate`. |
| `.git/tkt/` | The index, write lock and change feed: never committed, safe to delete (`tkt sync --rebuild` recreates them). Also the pins (`_tickets.pins.jsonl`): kept by `sync --rebuild`, lost if you delete the directory. |
