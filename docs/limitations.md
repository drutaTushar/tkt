# tkt limitations

This is the complete list of what tkt v2 does not do, does only partly, or does in a way that can surprise you. Each entry says what happens and what to do about it.

Who should read what:
- **Everyone:** §1–§5.
- **Running the web interface (`tkt serve`), or putting it behind a proxy:** §12.
- **Using tkt from Claude Code (the tkt skill):** §13.
- **Workstreams and journals:** §14.
- **Running agents (a factory):** all of it, together with [`factory-contract.md`](factory-contract.md). That contract turns the factory-relevant limits into rules (§3 setup, §7 protocols) and states the measured scale (§11).
- **Changing tkt:** also the design reasoning in [`ledger-design.md`](ledger-design.md) §10.

When you find a new limitation, add it here, in the same change as the code or test that revealed it.

---

## 1. Several machines, several clones

| Limitation | What happens | What to do |
|---|---|---|
| **No lock across machines.** Locking covers one repository on one machine. | Two machines can both claim the same ticket and both succeed. The double claim shows up only when their histories meet: after `git fetch` (if one pushed to `origin`'s default branch) or at merge. It then appears as a *conflicted* `assignee`. | Issue claims from one coordinator machine, or hold leases in an external service ([contract](factory-contract.md) P8). Watch `tkt list --conflicted` after each fetch. |
| **A separate clone is a separate repository,** even on the same machine. | Each clone has its own lock, live view and change feed. Two clones on one machine behave like two machines. | Run all agents of one machine in worktrees of **one** clone (`git worktree add`) ([contract](factory-contract.md) S1). |
| **Concurrent edits are merged, not prevented, across machines.** | After a merge, a field written differently on both sides is *conflicted*: `show` lists every value, and the first one is shown as current. Comments and labels from both sides are all kept. | Any new write to the field resolves it. Conditional writes (`--if`) on a conflicted field are refused until it is resolved. |
| **Other machines' work is invisible until fetched,** and then only on `origin`'s default branch. | Teammates' pushed but unmerged branches, other remotes and other branches of `origin` are never shown. | Merge (or pull) to see them. Name the remote `origin` ([contract](factory-contract.md) S4). |
| **Pins stay in one clone.** They are kept in `.git/tkt/`, not in git. | Other machines, other clones and teammates don't see them. Deleting `.git/tkt/` or the clone loses them (`sync --rebuild` keeps them). | When a follow-up matters to others, say so in the ticket too (a comment, a label). |
| **The change feed is local to the machine.** | Another machine's changes appear as feed rows only when they arrive here (fetch, pull, merge), timed by their arrival. | Treat the feed as a local signal. The global history is `git log`. |

## 2. One machine: what writes see

| Limitation | What happens | What to do |
|---|---|---|
| **A write builds on the whole live view,** including other worktrees' uncommitted and unmerged changes. | On one machine, writes never conflict: a later write simply replaces an earlier value, even one you never saw. | Pass `--if-rev <rev you read>` (or `--if field=value`) whenever a change depends on what you read. Exit code 3 means it changed. |
| **`--labels a,b` replaces the whole list,** as the live view shows it. | It removes labels that another worktree has just added. | Use `--add-label` / `--remove-label`, which touch only the named labels. |
| **`--description` replaces the whole description.** There is no merging of description edits. | Two machines editing it both keep their text; after merge the description is conflicted. On one machine, the later write wins. | `--description` requires `--if-rev`. Prefer comments for additions. |
| **One write lock per repository.** | Writes are serialized: about 30–60 ms each with 1–8 worktrees, so roughly 15–30 writes per second for everyone together. A writer waits up to 15 s for the lock, then gives up with exit code 5 (nothing written). | Retry with backoff. `TKT_BUSY_TIMEOUT_MS` changes the wait. |
| **No multi-ticket atomic command.** | Each command changes one ticket. The ledger supports all-or-nothing batches, but the CLI does not expose them. | Ask for `tkt batch` when a workflow needs one. |

## 3. What the live view shows

The live view (the default for every read) combines every worktree on the machine, the local branches nobody has checked out, and `origin`'s default branch.

| Limitation | What happens | What to do |
|---|---|---|
| **It is a prediction of the merge,** not what is merged. | A ticket closed on an unmerged branch shows as closed everywhere, marked "not merged here" (`here: false`, `⎇` in lists). | To know what is merged, read `show --branch` / `list --branch` in the main checkout, or check `written_by.<field>.here` ([contract](factory-contract.md) P4). |
| **Squash-merged branches stay in the live view until deleted.** | git cannot tell that a squash merge contains the branch, so the branch keeps contributing its events. The state is the same, but a later revert of the squash commit has no effect while the branch exists. | Delete branches after merging them. |
| **Deleting a branch withdraws its unmerged changes,** including a claim. | Intended ("abandon this work"), but deleting a branch by mistake makes its ticket changes disappear from the live view. | Recover the branch (`git reflog`); its events come back. |
| **Branches that share no history with yours** contribute every ticket event they contain. | Rare (unrelated histories). | None needed. |
| **Partial clones:** event files whose contents were not downloaded are skipped, with a warning. tkt never fetches. | Some changes are missing from the live view. | Fetch the missing objects, or use a full clone. |

## 4. Uncommitted work and the record in git

| Limitation | What happens | What to do |
|---|---|---|
| **An uncommitted event exists only as a file in one worktree.** | `git clean`, `git stash -u`, `git reset --hard` (after `git add`) and `git worktree remove --force` delete it. The change disappears from the live view, with `remove` rows in the feed. Verified: `git checkout -- .tickets` and plain `git stash` keep untracked event files. | Commit ticket changes with the code they belong to before cleaning up. |
| **A partial `git add` can split a batch,** and a raw-file reader can see part of one. All-or-nothing holds only for tkt's own readers. | Half of a multi-ticket change committed. | Always `git add .tickets` (the whole directory). |
| **Hand edits to event files are not detected,** unless the same event also exists elsewhere with different contents. | Silent corruption of history. | Never create, edit, rename or delete files under `.tickets/<shard>/` by hand; always use tkt. `tkt config validate` catches unparsable files. |
| **Nothing is ever deleted or rewritten.** Every action adds one small file. | 10,000 tickets × 10 actions = 100,000 files. git copes; the scan cost depends on ticket directories, not files. | Packing old tickets is a possible future addition, not built. |
| **No ticket deletion, id change, or comment editing.** | A mistaken ticket can only be closed (`wontfix`); a wrong comment can only be corrected by another comment. | Deliberate: the record is append-only. Removing a ticket's directory with `git rm` works but erases its history from then on. |
| **Text is normalised when stored.** | Trailing whitespace and leading blank lines are removed from descriptions and comments; CRLF becomes LF. | None needed; noted so nobody is surprised by a missing final newline. |

## 5. Identity, values and validation

| Limitation | What happens | What to do |
|---|---|---|
| **`TKT_ACTOR` is not authenticated.** | Any process can record any name. tkt identities are labels on events, not security principals. git's commit author is separate. | Trust comes from who can write to the repository. A factory assigns one distinct `TKT_ACTOR` per agent. |
| **Without `TKT_ACTOR`, every write records as `$USER`.** | Several agents become one actor, and claims cannot tell them apart. | Set `workflow.require_actor: true` so writes without it fail. |
| **Actor names are slugged:** lowercased, characters outside `a-z 0-9 . _ -` become `_`, 32 characters at most. | "Alice Smith" is recorded as `alice_smith`. Two different names can produce the same slug. | Use short, distinct, already-slugged names. |
| **Values are checked against the writer's `config.yml` only.** Reads never reject a value. | A branch with a different config can bring in a status, component or label the current config does not know. Shown as-is. | `tkt config validate` lists them. Write a valid value to fix one. |
| **Only known fields can be updated.** | Extra fields brought in by `tkt migrate` (unknown v1 keys) are shown by `show`, `list --json` and kept in the record, but `tkt update` cannot change them. | Ask for a generic `--set key=value` if you need it. |
| **Ticket ids have 32 random bits per day.** | Two machines creating more than about 100 tickets a day each risk a collision, about 1 in a million per day at that rate. A collision is detected (a warning about "independent starts"), not prevented. | At high volume, create tickets from one machine. |
| **Clocks matter only for display.** | A machine whose clock is far ahead drags the timestamps of later events forward with it. The order stays correct. There is no warning for future-dated events. | Keep clocks in sync (NTP). |

## 6. Revs, conditions and the change feed

| Limitation | What happens | What to do |
|---|---|---|
| **A rev is local to one machine's live index.** | Revs from different machines cannot be compared. | Use revs only with the tkt on the machine where you read them. |
| **`tkt sync --rebuild` changes every rev.** | An old `--if-rev` then fails with exit 3 (safe), and old feed cursors give exit 4. | Re-read after a rebuild. |
| **Deleting the live store by hand restarts revs at 1.** | Unlike `--rebuild`, a recreated store can reuse a number, so an `--if-rev` read before the deletion could match by coincidence. | After deleting `<git-common-dir>/tkt/`, re-read before conditional writes. Prefer `tkt sync --rebuild`. |
| **`--if` syntax limits.** | Values cannot contain `,` (it separates conditions) or `\|` (it separates alternatives). A condition on labels compares the whole comma-joined list. | Use `--if-rev` for anything more precise. |
| **The feed grows without pruning,** and a rebuild starts a new epoch. | Long-running machines accumulate rows. A consumer with an old cursor gets exit 4 and must resynchronise. | `sync --rebuild` trims the feed (with a reset). Feed rows are hints: re-read before acting. |
| **`changes --wait` polls.** | A write by tkt on the same machine is noticed within about 50 ms. A change made outside tkt (a `git pull`, a merge) is noticed within about a second. | None needed for agents; do not use it for sub-second coordination. |

## 7. The rendered view (`.tickets/.view/`)

| Limitation | What happens | What to do |
|---|---|---|
| **It is as fresh as the last tkt run or git hook** on this machine. Nothing refreshes it on a timer. | Agents reading the files may see stale state. | Act on it only with `--if-rev <rev in the file>` ([contract](factory-contract.md) P9). |
| **Some git operations run no hook:** `git reset`, `git stash`, and committing a merge after resolving conflicts. | "Not merged here" sections stay outdated until the next tkt command or `tkt sync`. | Run `tkt sync` after these. |
| **Hooks are installed per clone, and not always.** | `tkt init` installs them into `.git/hooks`. It does not touch hooks that are not its own, or a `core.hooksPath` directory (husky and similar); it prints the line to add instead. Clones do not inherit hooks. | Run `tkt init` once in every clone, and add the printed line where needed. |
| **Hooks call the tkt that installed them.** | If that binary moves, the hook falls back to `tkt` on `PATH`, and otherwise does nothing (git is never affected). | Run `tkt init` again after moving tkt. |
| **Other worktrees' copies are re-rendered only for tickets that change.** | A worktree's "not merged here" sections are fully recomputed only when it runs `tkt sync` (which the hooks do). | Normally invisible. Run `tkt sync` in a worktree whose files look wrong. |
| **Rendering problems are only warnings.** | An unwritable `.view` directory leaves stale files; commands still succeed. | Fix permissions, then `tkt sync`. |

## 8. Performance and scale

Measured numbers and the supported envelope are in the [contract](factory-contract.md) §11. In short:

| Limitation | What happens | What to do |
|---|---|---|
| **Every command scans every ticket directory in every worktree.** | About 4 ms per worktree per 1,000 tickets. Supported: about 12 worktrees at 1,000 tickets, or 4 at 5,000. | Stay within the envelope, or measure first. |
| **Each unmerged branch costs git work** on the first command after any commit. | About 2 ms per branch: 50 unmerged branches add about 0.1 s. | Delete merged and abandoned branches. |
| **`query` and `report` rebuild their snapshot on every run.** | About 70–100 ms at 1,000 tickets, on top of the command's scan. An open Reports page reruns its report on changes, at most one run at a time, about every 300 ms. | Fine for interactive use. |
| **`tkt sync` re-renders this worktree's whole view.** | About 300 ms at 1,000 tickets (it skips unchanged files). The git hooks run it on checkout, merge and rebase. | Fine for interactive use. |

## 9. Command line

| Limitation | What happens | What to do |
|---|---|---|
| **Human-readable output can change in any release.** | Scripts parsing it break. | Programs use `--json`. Its shapes are versioned ([contract](factory-contract.md) §5.3). |
| **No interactive form.** The yad desktop form was removed in v2. | `tkt new` needs `--title` (and other flags) or a JSON object on stdin. | Use the flags, `--stdin`, Claude Code with the tkt skill, or the web interface. |
| **Reports are tables.** The web page adds bars to columns of counts, but there are no charts. | Trends over many weeks read as a column of numbers. | `tkt report … --json` and chart the rows elsewhere. |
| **Report days are in the time zone of the machine running tkt.** | A browser in another zone sees the server's days; an agent with a different `TZ` buckets differently. | Start `tkt serve` (and agents) with the `TZ` you want. |
| **`activity` counts what the events record.** A v1 ticket's migration event carries its final state at its creation time. | v1 tickets closed before the migration count as opened and closed on the day they were filed. A close on an unmerged branch counts on the day it was written. | None; history after the migration is exact. |
| **A project template replaces the built-in one of that name completely.** | Improvements to that built-in report in later tkt versions do not reach the project. | Delete the project's copy to get the built-in one back (`tkt report --list` shows which is used). |
| **Pins are not reminders.** tkt never interrupts anyone. | A pinned ticket is seen when someone asks (`tkt pins`, "what's pinned?") or looks at the web page, whose top bar counts the pinned tickets not done yet. | Ask at the start or end of a session. |
| **The default pin list is named after the actor.** | Sessions that run with different `TKT_ACTOR`s pin to different lists; renaming the actor starts a new list. | `tkt pins` shows every list; name one with `--to` when a topic spans sessions. |
| **`query` is read-only SQL over a snapshot.** | Lists are comma-joined text (`labels`, `depends_on`). `rev` and `branches` are as of that moment. | Change tickets with `update`, `comment`, `claim`. |
| **`depends_on` is checked only when it is written.** | A dependency that later leaves the live view (it existed only on a branch that was deleted) blocks `--ready` for good; `config validate` warns about it. | Pass `update --depends-on` the remaining list (it sets the whole list). |

## 10. Migration from v1

| Limitation | What happens | What to do |
|---|---|---|
| **One way.** | v1 tkt cannot read v2 tickets. | Upgrade every machine and every agent's tkt together. |
| **Every other command refuses to run while v1 files exist.** | Including files arriving later from an old branch. | Run `tkt migrate` (it is idempotent). |
| **v1 `updated_at` and `rev` are not kept.** | `updated_at` becomes the time of the ticket's last event (its last comment or creation). | None. |
| **The backup of removed v1 files is local** (`<git-common-dir>/tkt/v1-backup/`). | Other clones do not have it; tracked files are also in git history, untracked ones only there. | Commit v1 tickets before migrating if they matter. |
| **Late branches need one manual step.** | Merging a branch that edited a v1 file after the migration gives a modify/delete conflict. | Keep the v1 file (`git add` it), run `tkt migrate`, `git add .tickets`, commit. |

## 11. Platform

| Limitation | What happens | What to do |
|---|---|---|
| **Tested on Linux only** (ext4, git 2.34, Bun 1.4). macOS and Windows are untested. | Unknown. | Report problems. |
| **No network file systems.** | SQLite locking needs one kernel: NFS or SMB can corrupt the live store or break the lock. | Keep the repository on a local disk. |
| **Containers are untested.** They must mount the repository at the same absolute paths as the host. | git records worktree paths as absolute paths; different paths make worktrees invisible. | See [contract](factory-contract.md) S2. |
| **Git repositories using reftable** are read through `git for-each-ref` instead of directly; this path is not tested with a real reftable repository. | Probably slower, possibly wrong. | Report problems. |
| **All tkt processes on a machine must run the same version.** | A tkt older than the live store refuses to run ("created by a newer tkt") instead of rebuilding it back and forth. | Upgrade all processes together. |
| **Without git,** tkt still works on one directory (its live store goes to `.tickets/.live/`), but there are no branches, worktrees, hooks or history. | Single-user use only. | Use git. |

## 12. Web interface (`tkt serve`)

| Limitation | What happens | What to do |
|---|---|---|
| **No authentication or authorisation.** It listens on 127.0.0.1 only, but every local user and process on the machine can reach that port. | Anyone who can connect can read and change every ticket. | Run it on a single-user machine, or put an authenticating proxy (minirex) in front and keep the port unpublished. |
| **No HTTPS.** | Plain HTTP on the loopback interface. | Let the proxy terminate TLS. |
| **`--actor-header` trusts the header blindly.** | A client that can send that header directly can write as anyone. Without the flag (or without the header), every web write is recorded as the server's own actor. | The proxy must set the header and strip any copy the client sent. |
| **Web edits are uncommitted files in the server's worktree.** | They are live immediately on this machine, but reach git (and other machines) only when someone commits them. The top bar shows how many there are. | Start `tkt serve` in the checkout whose branch should carry them (usually the main one) and commit `.tickets` there. |
| **Every edit is conditional on the rev the page showed.** Any change in between, even a comment, makes the edit fail (409), exactly as `--if-rev` does on the command line. | The page shows who changed what, reloads, and you redo the edit. Pages reload by themselves within about a second of a change, so this is rare unless agents are busy on that ticket. | Redo it. |
| **One project per server.** | No multi-repository view. | Run one server per project, each on its own port. |
| **The board and list load every ticket in one request** and filter in the browser. | Measured with 1,000 tickets and 12 worktrees: 170–200 ms and 413 KB per load. Each change triggers at most one reload per open page about every 250 ms, plus a `git status` for the uncommitted count. Larger projects are not measured. | Close idle tabs on very busy projects. |
| **A report runs in the server's process.** | A slow template query (a project's own SQL) delays every other request until it finishes. The built-in reports take tens of milliseconds at 1,000 tickets. | Keep project templates to plain queries; test them with `tkt report` first. |
| **Plain text only.** | Markdown is not rendered (report pages draw only headings, paragraphs and their tables); only `http(s)` links are made clickable. No attachments: `screenshot` and `logfile` are text fields. | Put files in the repository and link to them. |
| **Some fields are read-only in the page:** `reproducible`, `repro_rate`, `date_observed`, `screenshot`, `logfile`, and any unknown key. Labels are limited to the configured list. | Shown, but not editable. | `tkt update`. |
| **Pins are shown, not changed.** | No pin or unpin button. | Ask the agent, or `tkt pin` / `tkt unpin`. |
| **No claim or release buttons** (by design: claims are a factory primitive). | Status and assignee can still be set by hand. | `tkt claim` / `tkt release`. |
| **Dragging cards needs a mouse.** | Touch screens cannot drag. | Change the status on the ticket page. |
| **Settings are kept per browser origin** (`localStorage`). | Several tkt servers behind one proxy origin share their scope, filter and sort settings. | None needed; reset with Clear. |
| **Two themes: light and dark.** The page follows the system setting unless `--theme` or `TKT_THEME` fixes one. | A host with its own colours cannot match them exactly; the dark theme matches minirex. | Pick the nearer theme. |
| **Tested with current Chrome only** (headless). | Other browsers are untested; very old ones will not run it (it needs `EventSource` and modern JavaScript). | Report problems. |
| **No idle shutdown and no service management.** | The server runs until it is sent SIGTERM or SIGINT. | Start and stop it from the proxy or your session. |

## 13. The Claude Code skill

| Limitation | What happens | What to do |
|---|---|---|
| **It is installed per repository** (`.claude/skills/tkt/`), by `tkt init`. | Repositories where `init` never ran have no skill; Claude knows nothing about tkt there. | Run `tkt init`, and commit the skill. |
| **It describes tkt the tool, not a workflow.** | Without project or factory rules, Claude changes tickets only when asked and asks before committing; it will not claim or close work on its own initiative. | State your process in `CLAUDE.md` or the agent's instructions ([contract](factory-contract.md) §13). |
| **`tkt migrate` replaces local edits to the skill.** `init` keeps them, but reports the difference. | Project rules added to the skill are lost at the next upgrade (they stay in git history). | Keep project rules in `CLAUDE.md`. |
| **The commands of earlier versions are recognised only by their exact first line** (`# Ticket Operations`, `# File a Bug Ticket`) in the repository's `.claude/commands/`. | Renamed or edited copies stay, and copies in `~/.claude/commands/` are only reported. A leftover `/tkt` command clashes with the skill's name and may teach v1 habits. | Delete them by hand. |
| **It grants no permissions.** | Claude Code may ask before every `tkt` command. | Allow `Bash(./bin/tkt:*)` (or `Bash(tkt:*)`) in Claude Code's permission settings. |
| **It assumes the binary is `bin/tkt` at the repository root or `tkt` on `PATH`.** | Elsewhere, Claude has to be told where it is. | Say so in `CLAUDE.md`. |
| **Its examples use bash** (quoted heredocs for long text). | Untested with other shells and on Windows. | Report problems. |
| **Written for Claude Code's skill format only.** | Other agent tools may not load it. | Point them at `.claude/skills/tkt/SKILL.md` as plain instructions. |

## 14. Workstreams and journals

| Limitation | What happens | What to do |
|---|---|---|
| **A shape checks structure, not truth.** | tkt can require that every phase has a status, never that the status is right. | Review workstreams like any other report an agent writes. |
| **Journal numbers can repeat across machines.** On one machine they never do. | Two clones appending before they sync both write `#18`. Both entries are kept, ordered by time, and `journal NAME 18` returns both. | None needed; refer to entries by number and title. |
| **A conflict is per leaf of the state.** | Two machines changing different keys merge cleanly; the same key changed differently is marked conflicted until written again. An array is one leaf: two sessions changing one array conflict across machines, and on one machine the later write replaces the earlier. | Keep collections that change one item at a time as objects keyed by name. Pass `if_rev` when you rewrite an array you read. |
| **Size limits.** | The state warns above 8 KB and is refused above 64 KB; an entry warns above 4 KB and is refused above 32 KB. | Link to documents instead of copying them. Start a new workstream for a new story. |
| **Read-only in the web interface.** | People cannot add notes or change a state in the browser. | Ask the agent, or `tkt record`. |
| **Nothing is deleted.** | Entries cannot be edited or removed; a deleted state key stays in the history. | Correct with a later entry. Never record secrets: workstreams are committed. |
| **One repository each.** | No workstream spans repositories. | Mention the other repository's workstream by name in the state. |
| **The page guesses what a free-form state means.** | Any string that is exactly a status word (open, done, blocked…) becomes a coloured pill, wherever it appears; "41/43" counts as a test result only inside a tests section. A guess can be wrong. | Give the shape a `display` block, or use the Generic rendering. |
| **The new renderings read whole journal entries,** up to the last 500, to show results and a preview line. | A long journal makes the page load more. | Filter the journal; a server-side preview is a possible addition. |
| **The MCP server is minimal.** | Two tools, JSON responses only (no streaming, no resources or prompts). Over HTTP it has no authentication beyond `tkt serve`'s: 127.0.0.1 only. | Use the commands when MCP is not needed. |
