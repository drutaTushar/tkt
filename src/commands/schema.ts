import { SNAPSHOT_DDL } from "../snapshot";
import { CONTRACT, Tickets } from "../tickets";

/** tkt schema: query tables, valid values, and where the JSON shapes are documented. */
export function cmdSchema() {
  const t = Tickets.open();
  const { cfg, wf } = t;
  const v = (arr: string[] | undefined) => (arr ?? []).join(", ");
  const items = t.list();

  console.log(`# tkt query schema

\`tkt query\` and \`tkt report\` run on an in-memory snapshot of the live view
(\`--branch\`: this checkout only), built on every run. Writes are impossible:
change tickets with tkt update / comment / claim.

\`\`\`sql${SNAPSHOT_DDL}\`\`\`

## Valid values (from .tickets/config.yml)

| Column | Values |
|---|---|
| type | ${v(cfg.types)} |
| status | ${v(cfg.statuses)} |
| severity | ${v(cfg.severities)} |
| priority | ${v(cfg.priorities)} |
| component | ${v(cfg.components)} |
| environment | ${v(cfg.environments)} |
| labels | comma-separated: ${v(cfg.labels)} |
| reporter, assignee | actor names (TKT_ACTOR, else $USER); team: ${v(cfg.team)} |
| depends_on | comma-separated ticket ids |
| reproducible | 1, 0 or NULL |
| conflicts | comma-separated fields with concurrent, different values |
| branches | where the ticket's changes are (worktree branches, unmerged branches, origin/main) |
| unmerged | 1 if some change is not in this checkout yet |
| rev | use with \`--if-rev\` |

Workflow: claimable ${v(wf.claimable)} → claim sets ${wf.claimed}; release sets ${wf.released}; done: ${v(wf.done)}.

## Notes

- \`events\` holds every change, oldest first per ticket: sets/adds/removes are JSON.
- Comments are events too; \`comments\` lists the ones with a body.
- \`statuses\` is the config's list in order; done = 1 for workflow.done.
- \`pins\` holds the pinned tickets of every list (\`tkt pins\`): join \`pins.ticket_id\` to \`tickets.id\`.
- \`workstreams\` holds every workstream (\`tkt ws\`); \`state\` is its JSON document (NULL for a journal-only
  name), \`conflicts\` the conflicted paths. \`workstream_tickets\` joins workstreams to \`tickets.id\`.
- \`journal\` holds every journal entry (\`tkt journal\`): \`n\` is its number in that journal, \`entry\` the
  JSON object: \`json_extract(entry, '$.failed')\`.
- \`at\` is UTC: \`date(at, 'localtime')\` gives the local day, \`json_extract(sets, '$.status')\`
  the status an event set.
- For programs, prefer \`--json\` on list/show/log/changes: those shapes are
  contract ${CONTRACT}, documented in docs/factory-contract.md §5.3.

## Example queries

\`\`\`sql
-- Open tickets by priority
SELECT id, title, severity, component, assignee FROM tickets WHERE status = 'open' ORDER BY priority, severity;
-- Who did what this week
SELECT actor, op, COUNT(*) AS n FROM events WHERE at >= date('now', '-7 days') GROUP BY actor, op ORDER BY n DESC;
-- Tickets whose changes are not merged here yet
SELECT id, title, branches FROM tickets WHERE unmerged = 1;
-- Journal entries of one workstream that report failures
SELECT n, title FROM journal WHERE name = 'auth' AND json_extract(entry, '$.failed') > 0;
\`\`\`

## Current data

- tickets: ${items.length}`);
}
