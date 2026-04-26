# Ticket Operations

Query, update, comment on, and report project tickets stored in `.tickets/`.

## Reading tickets
- **Single ticket**: `Read .tickets/<ID>.md` — fastest, no tool needed, full markdown content
- **Filtered list**: `./bin/tkt list --status open --severity Critical --component Auth`
- **Raw SQL**: `./bin/tkt query "SELECT id,title,status,severity FROM tickets WHERE ..."`
- **Full text search**: `grep -r "keyword" .tickets/*.md`

## Writing tickets
- **Update fields**: `./bin/tkt update <ID> --status closed --assignee tushar`
- **Add comment**: `./bin/tkt comment <ID> "text"`
- **Valid values** for status, severity, priority, component, type, environment: read `.tickets/config.yml`

## Reports
- `./bin/tkt report --template summary` — overall status with critical issues
- `./bin/tkt report --template weekly` — opened and closed in the last 7 days
- `./bin/tkt report --template component --component Auth` — one component

## Syncing
If tickets.db is missing or stale: `./bin/tkt sync`

## Typical workflows

**User asks "what's open and critical?"**
→ `./bin/tkt list --status open --severity Critical`

**User asks "close BUG-0042"**
→ `./bin/tkt update BUG-0042 --status closed`
→ `git add .tickets/BUG-0042.md && git commit -m "ticket: close BUG-0042"`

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
