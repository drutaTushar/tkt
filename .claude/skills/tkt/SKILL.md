---
name: tkt
description: Use the tkt ticket system of this repository to find, read, file, update, comment on, claim and report on tickets kept in .tickets/ as git-committed event files. Use it whenever the user mentions tickets, bugs to file or track, ticket ids such as 20261208-1a2b3c4d, claiming, assigning or closing work, pinning a ticket to come back to or asking what is pinned, workstreams or journals (keeping the working context of a larger story: its state, phases, decisions, tests, tickets and a journal of steps), what changed on tickets, or ticket reports, and before reading or touching anything under .tickets/.
---

# tkt

tkt is a ticket system that lives in the git repository. This skill explains how to use the tool correctly: its commands, its rules and the mistakes to avoid. Full flag list, JSON shapes and config keys: [reference.md](reference.md).

## Your process comes from the project, not from tkt

tkt provides primitives (file, update, comment, claim, conditional writes, a change feed). It does **not** decide when to claim, what each status means, who works on what, or when to commit. Those rules come from the project: its CLAUDE.md, the instructions of whoever started you (for example an agent factory), or the user. Follow them. If there are none, change tickets only when the user asks, and ask before committing.

## How tkt works (read once)

- Every action on a ticket is one **immutable event file**: `.tickets/<shard>/<ticket-id>/<timestamp>-<actor>-<random>.md`. tkt computes each ticket's current state from its events.
- A write adds a new, **uncommitted** file in the checkout where you ran tkt. tkt never commits, pushes or merges.
- On one machine, every command reads the **live view**: all worktrees of the repository, its local branches and `origin`'s default branch, committed or not. `--branch` narrows a read to what is in the current checkout.
- Every ticket has a **`rev`** that increases with every change to it (comments included). Writes can be made conditional on it.
- `.tickets/.view/<id>.md` is a rendered, read-only copy of each ticket, refreshed by tkt and by git hooks. It is a cache, not the record.

## Running it

- Use `bin/tkt` at the repository root if it exists, otherwise `tkt` on `PATH`. The examples below write `tkt`.
- Add `--json` whenever you will parse the output; the human-readable format can change between releases. Errors then arrive as JSON on stderr: `{"error", "code", "changes"?}`.
- **Identity:** every change is recorded as `TKT_ACTOR` (default: `$USER`). If you were given an actor name, use it on every command. Each Bash tool call starts a fresh shell, so set it per command (`TKT_ACTOR=agent-7 tkt ...`) unless it is already in the session's environment. Never switch names in the middle of a task. If the config has `require_actor: true`, writes fail without it.
- **Valid values** (statuses, severities, priorities, components, types, labels, environments) come from `.tickets/config.yml`. Read it, or run `tkt schema`, before writing. Never invent values: an unknown one fails with exit 1 and the error lists the allowed ones. Matching is case-insensitive; the config's spelling is stored.

## Reading

| Need | Command |
|---|---|
| One ticket (fields, conflicts, unmerged changes, description, comments) | `tkt show <ID>` (`--json` for `rev` and everything else) |
| Without running tkt | Read `.tickets/.view/<ID>.md`: may be stale; its header gives the `rev` to act on |
| History: who changed what, when, on which branch | `tkt log <ID>` |
| Lists | `tkt list --status open,review --severity Critical --component Auth --label mobile` |
| Unassigned | `tkt list --assignee ""` |
| Claimable now (unassigned, claimable status, no conflict, dependencies done) | `tkt list --ready` |
| Fields changed differently on two histories / changes not merged here | `tkt list --conflicted` / `tkt list --unmerged` |
| Only what is in this checkout | add `--branch` to `list`, `show`, `query` |
| SQL (read-only snapshot; tables `tickets`, `comments`, `events`) | `tkt schema` first, then `tkt query "SELECT id, title FROM tickets WHERE ..."` |
| Text search | `grep -ril "word" .tickets/.view/`, or SQL on `tickets.description` and `comments.body` |
| What changed since a cursor | `tkt changes --since <cursor>` (every run prints the next cursor); `--wait 30` blocks until something happens |
| What happened by day or week: opened, closed, moves, who | `tkt report --template activity --json` (`--by week --last 8`) |
| Other reports | `tkt report --list`; `summary` (the default), `weekly --days 7`, `component --component Auth`. `--json` gives each table's rows in `sections` |
| What the user pinned to come back to | `tkt pins --json` (every list, most recently changed first); `tkt pins <list>` for one (see Pins) |
| Where a larger story stands: its state, tickets' progress, latest journal headlines | `tkt ws` (the list), `tkt ws <name>`; `tkt journal <name>` (see Workstreams) |

`list` orders by priority, then severity, then age. Ids look like `20261208-1a2b3c4d` (tickets migrated from tkt v1 keep 4 hex digits). Don't guess ids: find them with `list` or `query`.

## Writing

```bash
tkt update <ID> --status review --priority P1 --assignee bob
tkt update <ID> --add-label regression --remove-label mobile
tkt update <ID> --depends-on <ID>,<ID>          # replaces the whole list ("" clears it)
tkt comment <ID> "Short note"
tkt comment <ID> --stdin <<'EOF'
Longer text: any quotes, any lines.
EOF
tkt update <ID> --if-rev 7 --description "$(cat <<'EOF'
The whole new description.
EOF
)"
```

**Filing a ticket.** Work out the title, type, component, severity, priority, labels, environment and a description (steps to reproduce, expected and actual behaviour, relevant files) from the conversation; ask only for what you cannot infer. Pass long text as JSON on stdin so quotes and newlines survive:

```bash
tkt new bug --stdin --json <<'EOF'
{"title": "Login fails on Safari", "component": "Auth", "severity": "Major", "priority": "P2",
 "labels": ["regression"], "description": "Steps:\n1. Open Safari\n2. Tap Login\n\nExpected: the modal opens.\nActual: nothing happens."}
EOF
```

Short tickets can use flags: `tkt new bug --title "..." --component Auth --severity Major --json`. The type is the first argument (or `--type`). Missing fields take the config's `defaults`; `status` starts as `open` and `reporter` is you. The result gives the new `id` and the event file's `path`.

**Claiming.** `tkt claim <ID>` assigns the ticket to you and moves it to the config's `workflow.claimed` status. It succeeds only if the ticket is unassigned and in a `workflow.claimable` status. Claiming a ticket you already hold changes nothing, so retrying is safe. `tkt release <ID>` unassigns it and sets `workflow.released`, only if you hold it. `--from <actor>` takes over or releases someone else's claim, only if they still hold it. Whether and when to claim is your process's decision.

## Pins: tickets the user wants to come back to

Pins are the user's follow-up lists: tickets filed or found during a task that they don't want to lose track of while the task goes on. They are not ticket state: pinning never changes a ticket, its `rev` or its history, writes nothing under `.tickets/` (there is nothing to commit), and stays on this machine, where every worktree of the clone sees it.

- **Pin only when the user asks** ("pin that", "keep this one", "remember this for later", "add it to my list"). Never pin on your own initiative. Put their reason in `--note` when they give one: `tkt pin <ID> --note "check after the auth refactor" --json`. Several ids may follow `pin`.
- **Lists.** Without `--to`, a pin goes to the list named after your actor (`TKT_ACTOR`, else `$USER`). If the user names a list ("pin it under payments"), use `--to payments`, and keep using that list for the rest of the conversation. Say which list you used. Pinning a pinned ticket again only changes its note.
- **When the user asks what is pinned** ("what's pinned?", "what was I tracking?", "did I forget anything?"), or comes back to earlier work, run `tkt pins --json` and summarise each list: what is still open (status and note first), then what is done. A ticket whose `ticket` is `null` is not in the live view any more (its branch is gone). Don't unpin anything unless asked.
- **Unpin when the user says so:** `tkt unpin <ID>` removes it from every list (`--from <list>`: from one); `tkt unpin --done` removes the pinned tickets that are now done.
- The web interface shows pins (a badge on each ticket, a Pinned filter, a count in the top bar) but cannot change them.

## Workstreams: the working context of a larger story

A workstream is a named, committed summary of a larger piece of work: a feature, a plan, a migration, an investigation. It has a **state** (one JSON document: where the story stands now), a **ticket set** (the story's tickets, with live progress) and a **journal** (numbered entries: what happened, step by step). It is how the user, and the next session, learn where things stand without asking you or reading long documents. It lives in `.tickets/ws/` and is committed like tickets.

- **When.** Start a workstream when the user asks you to track a story, or when the project's CLAUDE.md says to. If you are told which workstream you work on, keep it current: record at the end of each meaningful step (a phase done, a decision, a test run, a finding), and whenever you learn something the next session would otherwise lose. File bugs as tickets as usual; `tkt new ... --ws <name>` also adds the ticket to the workstream.
- **Read cheaply, before writing.** `tkt ws <name>` gives the state, the tickets' progress and the latest journal headlines. `tkt journal <name> --last 10` gives headlines only (oldest first); fetch whole entries by number only when you need them (`tkt journal <name> 14`, `14..17`). Filters: `--after N` (a cursor), `--since/--until DATE`, `--kind K`, `--grep "words"`, `--count`. `tkt ws <name> --log --since <time>` shows only what changed since you last looked. `--json` on all of them.
- **Write in one call**, all or nothing:

  ```bash
  tkt record auth --stdin --json <<'EOF'
  {"entry": {"kind": "test-run", "title": "sso-e2e on staging: 41 of 43 pass", "passed": 41, "failed": 2, "tickets": ["20261230-77aa01bc"]},
   "state": {"status": "testing", "phases": {"p3": {"status": "testing"}}, "next": ["Fix 20261230-77aa01bc", "Re-run sso-e2e"]},
   "tickets": {"add": ["20261230-77aa01bc"]}}
  EOF
  ```

  Any of `entry`, `state` and `tickets` can be left out. The first record of a workstream needs `state` with a `title`. The result has the entry's number `n`, the state's `rev`, ticket progress, `conflicts` and `warnings`: read the warnings.
- **You choose the shape.** tkt stores any JSON and imposes no schema. Use the structure that best tells this story at this stage, and change it as the work changes: while designing, options, decisions and open questions; while implementing, phases and blockers; while testing, suites, results and coverage. Delete sections that stopped helping (`null`). Only a few keys are reserved: in the state `title` (one line, required), `status` (one word: active, design, testing, blocked, paused, done…; `done` and `dropped` hide it from `tkt ws`), `summary` (1–3 sentences: where it stands) and `shape`; in entries `title` (one line, required), `kind` (your label for the entry's shape) and `tickets` (ids it is about).
- **Rules that keep it readable and cheap:**
  - The state is a summary for a person with two minutes. Link to details instead of copying them: a repository path, a journal entry number, a ticket id. tkt shows every ticket id with its live status, so never copy ticket text into it.
  - `state` is a JSON merge patch: send only what changed. Objects merge, arrays and values replace, `null` deletes. A three-leaf patch costs a few dozen tokens; rewriting the whole state costs hundreds.
  - For collections you update one item at a time (phases, test suites, decisions), use objects keyed by short stable names (`"phases": {"p3": {...}}`), not arrays: two sessions editing one array conflict, but different keys merge.
  - When you rewrite something you read, such as an array, add `"if_rev": <rev you read>`: exit 3 means it changed meanwhile.
  - Journal entries are permanent. To correct one, add a new entry that says so (`"corrects": 12`). Use the same shape for the same `kind`: `tkt journal <name> --kinds` shows the kinds this journal uses and their keys.
  - Stay under about 8 KB of state and 4 KB per entry (tkt warns beyond that, and refuses 64 KB / 32 KB). Never record secrets: all of this is committed to git.
- **Shapes.** A repository may standardise workstreams with shapes (`tkt ws --shapes`: the built-in `feature`, `investigation` and `migration`, and its own in `.tickets/shapes/`). If a workstream names one (`"shape": "feature"`), or the repository has a `default` shape, read it once (`tkt ws --shape <name>`: rules and examples) and follow it for the keys it names. Beyond them you are as free as before. With `check: warn` problems come back as warnings; with `check: enforce` the write is refused with every problem listed: fix them all and retry. Suggest a built-in shape when it fits the story; don't impose one the user didn't ask for. A shape's `display` block only tells the web page how to draw it; it never limits what you write. If the user asks you to write a shape, the format is in reference.md, "Shapes".
- **Conflicts.** On one machine, concurrent records from several sessions all land (journal numbers never repeat). After histories from different machines merge, a leaf both sides changed differently is listed in `conflicts` (`tkt ws <name>` shows every value); writing that leaf again resolves it.
- The web interface shows workstreams (a Workstreams page, a page per workstream, a line on each ticket's page) but cannot change them. MCP clients get the same two operations as tools `record` and `read` when the user has set up `tkt mcp`; their arguments are the JSON above.

## Conditions and exit codes

If you change a ticket based on what you read earlier, say what you expect, so a concurrent change is never silently overwritten:

```bash
tkt update <ID> --status closed --if-rev 7                     # only if nothing changed since rev 7
tkt update <ID> --status review --if assignee=agent-7          # only if I still hold it
tkt update <ID> --assignee bob --if "status=open|review,assignee="   # | = either value; empty = unset
```

| Exit | Meaning | Do |
|---|---|---|
| 0 | Done (`"changed": false` if nothing needed writing) | |
| 1 | Error: invalid value, unknown ticket, bad flag | Read the message; fix the call; don't retry blindly |
| 3 | Conflict: the ticket changed since you read it, someone else holds it, or the field is conflicted. **Nothing was written.** The error lists the changes you missed | Re-read (`tkt show <ID>`), decide again, then retry or report back |
| 4 | (`changes`) The index was rebuilt; your cursor is from before | Re-read what you care about; continue from the new cursor |
| 5 | Busy: the write lock was not free within 15 s. Nothing was written | Wait a few seconds and retry; don't loop tightly |

If a tkt call was killed or timed out, its outcome is unknown: re-read before retrying.

## Branches, worktrees and conflicts

- The live view includes unmerged branches. A ticket closed by an agent on its branch shows `closed` everywhere at once, but "not merged into this checkout yet" (`show` lists such changes; in JSON, `written_by.<field>.here` is `false`). To know what is really merged, read with `--branch` from the checkout of the target branch.
- Within one machine, writes never conflict. When histories from different machines meet (after a fetch or a merge) and both changed a field differently, tkt keeps both values, shows the latest, and marks the field ⚠ conflicted (`tkt show` lists every value, who wrote it and on which branch). A new write to the field resolves it. Ask the user which value is right before resolving. Labels and comments from both sides are simply kept.
- A conflicted field never satisfies an `--if field=value` condition.

## Committing (when your process says so)

- Commit ticket changes with the code they describe, and always add the whole directory: `git add .tickets <code paths>`. Adding only some event files can split a change that belongs together.
- Uncommitted ticket changes are new files. `git clean`, `git stash -u`, `git reset --hard` (after `git add`) and `git worktree remove --force` delete them. Plain `git stash` and `git checkout -- .tickets` leave them alone.
- Ticket files never conflict in git merges, rebases or cherry-picks: every change is a new file.

## Gotchas

1. **Never create, edit, move or delete anything under `.tickets/` with Edit, Write, `rm`, `mv` or `sed`**, including `.view/` files and `config.yml` unless the user asks for a config change. Only tkt writes tickets; hand edits bypass the lock and the history, and edits to `.view/` are overwritten.
2. **`--labels` and `--depends-on` replace the whole list**, as you last saw it, dropping anything someone else just added. Use `--add-label` / `--remove-label` for labels.
3. **`--description` replaces the whole description and requires `--if-rev`.** Re-read first; keep what you don't mean to change.
4. **Every change bumps `rev`, comments included.** An `--if-rev` failing after someone only commented is normal: re-read and retry.
5. **`--assignee me` assigns the literal name "me".** Use your actor name, or `tkt claim`. Actor names are normalised: lowercased, characters outside `a-z 0-9 . _ -` become `_`, at most 32 characters ("Dana Lee" becomes `dana_lee`). Compare against the normalised name.
6. **`claim` refuses a ticket that is already assigned or not in a claimable status** (exit 3), even if the assignment was made by hand. Use `--from <holder>` only when your process allows takeovers.
7. **There is no delete, no undo and no comment editing.** Close or reject a ticket with a done status (see `workflow.done`), undo a change by writing the previous value, correct a comment with another comment. History keeps everything.
8. **`.view/` files can be stale** (they are refreshed by tkt runs and git hooks). Act on them only with `--if-rev`, or re-read with `tkt show`.
9. **Other machines are invisible until git brings their commits.** There is no lock across machines: two machines can both claim one ticket, which surfaces later as a conflicted `assignee`.
10. **`tkt query` cannot write**, and lists in it are comma-joined strings (`labels LIKE '%mobile%'`). Run `tkt schema` before writing SQL.
11. **Changing `config.yml` does not change existing tickets.** `tkt config validate` lists tickets whose values are no longer valid.
12. **If tkt says v1 ticket files exist,** every command refuses until `tkt migrate` runs. Ask the user first: it converts and removes the old files (keeping a local backup).
13. **Timestamps are UTC.**

## Limits

- Coordination (lock, live view, feed) covers **one machine**. Across machines, git is the only channel.
- Writes are serialised per repository: tens of milliseconds each, roughly 15–30 writes per second for everyone together.
- Every command scans every ticket in every worktree, about 4 ms per worktree per 1,000 tickets: fine up to about 12 worktrees at 1,000 tickets.
- Plain text only: no attachments, no markdown rendering in the web interface; `screenshot` and `logfile` are text fields.
- The web interface (`tkt serve`) has no login, listens on 127.0.0.1 only, and writes into the checkout where it was started, uncommitted.
- Event files are never deleted; the history only grows.
- Pins live in `.git/tkt/` on this machine: other machines and clones don't see them, and deleting `.git/tkt/` loses them.
- Workstreams are one repository each; tkt checks a shape's structure, never whether the state is true. Journal numbers can repeat when two clones append before syncing (both entries are kept).
