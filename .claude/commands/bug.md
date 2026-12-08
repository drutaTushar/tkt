# File a Bug Ticket

Files a bug with `tkt new bug` and field flags. You gather the details from the conversation; `tkt` validates every value against `.tickets/config.yml` and writes the ticket as an event file under `.tickets/`.

## When to use
- User types `/bug`
- User asks you to "file a bug", "create a bug ticket", "log this issue"
- You discover a bug while investigating code and the user agrees it should be tracked

## Workflow
1. Find the repo root: `ROOT=$(git rev-parse --show-toplevel)`
2. Read `.tickets/config.yml` for the valid components, severities, priorities, labels and environments.
3. Work out from the conversation: title, component, severity, priority, labels, environment, affected version, and a description (steps to reproduce, expected vs actual, relevant files and lines). Ask the user only for what you cannot infer.
4. Create it. Pass the description on stdin so quotes and newlines survive:
   ```bash
   jq -n --arg title "..." --arg component Auth --arg severity Major --arg priority P2 \
         --arg labels "regression" --arg description "$DESCRIPTION" \
         '{title:$title, component:$component, severity:$severity, priority:$priority, labels:$labels, description:$description}' \
     | "$ROOT/bin/tkt" new bug --stdin --json
   ```
   Short tickets can use flags instead: `"$ROOT/bin/tkt" new bug --title "..." --severity Major --component Auth --json`
5. The JSON result has `id` and `path`. Show the user the ticket id.
6. Ask: "Commit this ticket now?" If yes:
   ```
   git add .tickets
   git commit -m "ticket: add <ID> — <title>"
   ```

## Notes
- Valid values come from `.tickets/config.yml`, never invent them. An invalid value fails with exit 1 and lists the allowed ones.
- Never create or edit files under `.tickets/` by hand; always go through `tkt`.
- People who prefer a form can file tickets in the web interface (`tkt serve`).
