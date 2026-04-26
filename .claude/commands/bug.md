# File a Bug Ticket

Opens a yad form pre-populated with project config values, saves the ticket as a markdown file in `.tickets/`, and syncs to SQLite.

## When to use
- User types `/bug`
- User asks you to "file a bug", "create a bug ticket", "log this issue"
- You discover a bug while investigating code and the user agrees it should be tracked

## Workflow
1. Run `./bug-yad.sh` from the repo root — this opens the GUI form and pipes output directly into `tkt new bug --json`
2. The command prints the created ticket ID and file path on success
3. Show the user the ticket ID (e.g. `BUG-0003`)
4. Ask: "Commit this ticket now?" If yes: `git add .tickets/<ID>.md .tickets/.counter && git commit -m "ticket: add <ID> — <title>"`

## Notes
- The form dropdowns are driven by `.tickets/config.yml` — components, severities, priorities, types, and environments are all project-specific
- If yad is not available or the form is cancelled, say so and stop
- Do not re-open the form after cancellation
- Do not alter the ticket file after creation unless the user asks

## If the user wants to file without the GUI (non-interactive)
Use `tkt new bug` with flags:
```
./bin/tkt new bug --title "..." --severity Major --priority P2 --component Auth --labels "regression" --description "..."
```
Valid values for each field are in `.tickets/config.yml`.
