# Ticket Operations

Find, read, update, comment on, claim and report on the project's tickets with `./bin/tkt`. Tickets are an event record under `.tickets/`, committed with the code; tkt computes their current state.

## Before you start
- Find the repo root (`git rev-parse --show-toplevel`) and run `bin/tkt` from there.
- Read `.tickets/config.yml` for the valid statuses, severities, priorities, components, types, labels and the workflow. Never invent values; an invalid one fails with exit 1 and lists the valid ones.
- Use `--json` whenever you will parse the output.

## Reading
- **One ticket**: `./bin/tkt show <ID>` (fields, conflicts, changes not merged here, description, comments). `--json` gives `rev` and everything else.
- **Quick read without running tkt**: `Read .tickets/.view/<ID>.md`. It is a read-only cache and may be stale; its header gives the `rev` to act on.
- **History**: `./bin/tkt log <ID>` (every change: who, when, which branch).
- **Lists**: `./bin/tkt list --status open --severity Critical --component Auth`; `--assignee ""` for unassigned; `--label x`; `--ready` (claimable now); `--conflicted`; `--unmerged`.
- **SQL**: run `./bin/tkt schema` first, then `./bin/tkt query "SELECT id, title, status FROM tickets WHERE ..."`. Tables: `tickets`, `comments`, `events`. Read-only.
- **Search text**: `grep -ri "keyword" .tickets/.view/` (rendered tickets), or SQL on `tickets.description` / `comments.body`.
- **What changed since a cursor**: `./bin/tkt changes --since <cursor>` (every run prints the next cursor).

`list`, `show` and `query` see the live view: every worktree and unmerged local branch on this machine. Add `--branch` for this checkout only. A field marked ⚠ conflicted was changed differently on two histories; `show` lists the values.

## Writing
- **Fields**: `./bin/tkt update <ID> --status review --assignee bob --priority P1`
- **Labels**: `--add-label x --remove-label y`. Avoid `--labels a,b` unless you mean to replace the whole list.
- **Dependencies**: `--depends-on <ID>,<ID>` (replaces the list).
- **Description**: `./bin/tkt update <ID> --description "..." --if-rev <rev>`. `--if-rev` is required.
- **Comment**: `./bin/tkt comment <ID> "text"`, or long text with `--stdin`. Comments never conflict.
- **Claim / release**: `./bin/tkt claim <ID>` assigns it to `$TKT_ACTOR` and starts it; exit 3 means someone else has it. `./bin/tkt release <ID>` gives it back.
- **New tickets**: use the `/bug` skill, or `./bin/tkt new <type> --title "..." ...`.
- **Resolve a conflict**: write the value you want (`./bin/tkt update <ID> --status review`), after checking with the user which one is right.

Rules:
- If you change a ticket based on something you read earlier, pass `--if-rev <rev you read>`, or a field condition such as `--if assignee=$TKT_ACTOR` or `--if "status=open|review"`.
- Exit **3**: it changed meanwhile and nothing was written. The error lists the changes. Re-read, decide again, retry or tell the user.
- Exit **5**: busy; retry shortly. Exit **4** (from `changes`): re-read what you care about and use the new cursor.
- Never create, edit or delete files under `.tickets/` with Edit/Write. Always go through tkt.
- Writes land as new, uncommitted files in the current checkout. Commit them with the related code: `git add .tickets <code paths>` (always the whole `.tickets` directory). Never run `git clean`, `git stash -u` or `git reset --hard` while ticket changes are uncommitted.

## Reports
- `./bin/tkt report --template summary`: status counts, critical issues, by component, unassigned.
- `./bin/tkt report --template weekly`: opened and closed in the last 7 days.
- `./bin/tkt report --template component --component Auth`: one component.
- Custom: `.tickets/templates/<name>.sql` (`-- @section: name` blocks) plus `<name>.md` (`{{name}}` placeholders), then `--template <name>`. Any `--flag value` becomes `{{flag}}`.

Print the markdown output in the chat.

## Typical requests

**"What's open and critical?"**
→ `./bin/tkt list --status open --severity Critical`

**"Close 20261208-fb196e04"**
→ `./bin/tkt show 20261208-fb196e04 --json` (note `rev`)
→ `./bin/tkt update 20261208-fb196e04 --status closed --if-rev <rev>`
→ Offer: `git add .tickets && git commit -m "ticket: close 20261208-fb196e04"`

**"What should I work on next?"**
→ `./bin/tkt list --ready` (ordered by priority, then severity, then age)

**"Take the login bug"**
→ Find it with `list`, then `./bin/tkt claim <ID>`. On exit 3, say who has it.

**"What happened on the auth ticket?"**
→ `./bin/tkt log <ID>`

**"Weekly report"**
→ `./bin/tkt report --template weekly`

**You find a bug while coding**
→ Mention it and ask whether to file it. If yes, use `/bug`.
