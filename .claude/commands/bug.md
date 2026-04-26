# File a Bug Ticket

Opens a yad form pre-populated with project config values, saves the ticket as a markdown file in `.tickets/`, and syncs to SQLite. The `tkt` binary handles everything — form construction, config-driven dropdowns, file writing, and DB sync.

## When to use
- User types `/bug`
- User asks you to "file a bug", "create a bug ticket", "log this issue"
- You discover a bug while investigating code and the user agrees it should be tracked

## Workflow
1. Find the repo root: `ROOT=$(git rev-parse --show-toplevel)`
2. Run `"$ROOT/bin/tkt" new bug` — opens the yad GUI form with dropdowns driven by `.tickets/config.yml`, saves the ticket, and syncs the DB
3. The command prints the created ticket ID and file path on success
4. Show the user the ticket ID (e.g. `BUG-0003`)
5. Ask: "Commit this ticket now?" If yes:
   ```
   git add .tickets/<ID>.md .tickets/.counter
   git commit -m "ticket: add <ID> — <title>"
   ```

## Notes
- Form dropdowns are driven by `.tickets/config.yml` — never hardcoded
- If yad is cancelled, `tkt` exits with an error — report it and stop
- Do not re-open the form after cancellation
- Do not modify the ticket file after creation unless the user asks

## If the user wants to file without the GUI
```bash
ROOT=$(git rev-parse --show-toplevel)
"$ROOT/bin/tkt" new bug --title "..." --severity Major --priority P2 --component Auth --labels "regression" --description "..."
```
Valid values for each field are in `.tickets/config.yml`.
