# Ticket Operations

Query, update, comment on, and report project tickets stored in `.tickets/`.

## Reading tickets
- **Single ticket**: `./bin/tkt show <ID>`, or `Read .tickets/<0-9>/<ID>.md` (find it with `ls .tickets/*/<ID>.md`)
- **Filtered list**: `./bin/tkt list --status open --severity Critical --component Auth`
- **Raw SQL**: `./bin/tkt query "SELECT id,title,status,severity FROM tickets WHERE ..."`
- **Full text search**: `grep -r "keyword" .tickets/[0-9]/`
- **What changed since I last looked**: `./bin/tkt changes --since <cursor>` (the cursor is printed by every `tkt changes`)

## Writing tickets
- **Update fields**: `./bin/tkt update <ID> --status closed --assignee tushar`
- **Update only if nobody changed it since you read it**: add `--if-rev <rev>` (the `rev:` line in the ticket)
- **Claim**: `./bin/tkt update <ID> --status in-progress --assignee <you> --if status=open,assignee=`
- **Rewrite description**: `./bin/tkt update <ID> --description "..." --if-rev <rev>` (`--if-rev` is required)
- **Add comment**: `./bin/tkt comment <ID> "text"` (append-only, never conflicts)
- **Never** edit ticket files directly with Edit/Write — it bypasses locking and `rev`
- Exit code **3** = conflict: the ticket changed since you read it. The error shows what changed; re-read, reconsider, retry.
- **Valid values** for status, severity, priority, component, type, environment: read `.tickets/config.yml`

## Reports
Reports use paired `.sql` + `.md` files in `.tickets/templates/`. Built-in templates:
- `./bin/tkt report --template summary` — status counts, critical issues, breakdown by component, unassigned
- `./bin/tkt report --template weekly` — opened and closed in last 7 days
- `./bin/tkt report --template component --component Auth` — all tickets in one component

To write a custom report: create `.tickets/templates/<name>.sql` (with `-- @section: name` blocks) and `.tickets/templates/<name>.md` (with `{{name}}` placeholders), then run `tkt report --template <name>`.

## DB schema
Before writing any SQL query, run `./bin/tkt schema` to get the full table schema with valid enum values. This is essential — valid values for component, severity, status etc. are project-specific.

## Syncing
Automatic — every command re-indexes changed files. `./bin/tkt sync` forces a full re-index.

## Typical workflows

**User asks "what's open and critical?"**
→ `./bin/tkt list --status open --severity Critical`

**User asks "close 20260426-7a23"**
→ `./bin/tkt update 20260426-7a23 --status closed`
→ `git add .tickets/*/20260426-7a23.md && git commit -m "ticket: close 20260426-7a23"`

**User asks "weekly report"**
→ `./bin/tkt report --template weekly`
→ Print the markdown output in chat

**User asks "what tickets are in the Auth component?"**
→ `./bin/tkt list --component Auth` or
→ `./bin/tkt query "SELECT id,title,status,severity FROM tickets WHERE component='Auth' ORDER BY priority"`

**You find a bug while coding**
→ Mention it, ask if the user wants to file it
→ If yes, use `/bug` to open the form or `tkt new bug --flags` if non-interactive

## Important
- Always read `.tickets/config.yml` before filing or updating tickets to use valid field values
- Never invent component names, severity levels, or labels not in the config
- Ticket markdown files are the source of truth — the DB is a cache
