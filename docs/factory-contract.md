# tkt ↔ software factory contract

**Contract version 1** (2026-12-08). Implemented by tkt 2.0.0-dev (`docs/tkt-v2-spec.md`), which is built on the ledger (`docs/ledger-design.md`). The protocols and guarantees below are exercised by the contract tests in `test/contract/` (§12). Agents learn the tool itself from the tkt skill (§13); this document is for whoever builds the factory around it.

**Who this is for:**
- the people and agents who build a software factory on top of tkt;
- the people who change tkt.

**Normative words:**
- **MUST / MUST NOT**: breaking the rule breaks a guarantee.
- **SHOULD**: the recommended way; deviate only knowingly.
- **MAY**: optional.

---

## 1. The deal in one paragraph

tkt keeps the record: every ticket and every action on it, as files committed with the code. On one machine it also provides coordination primitives: a write lock, conditional writes, a claim, and a change feed. The factory owns everything about *running* work:

- choosing tickets and starting agents;
- worktrees and branches;
- leases, liveness and takeovers;
- commits, pushes, merges;
- coordination across machines.

tkt never schedules, commits, expires a claim, or talks to Claude. The factory never edits ticket files directly.

---

## 2. Who does what

| Concern | tkt | Factory |
|---|---|---|
| Ticket record and history | ✔ writes immutable event files | commits them (tkt never commits) |
| Current state, live view, conflicts | ✔ | reads it |
| Write lock on one machine | ✔ one per repository, across all worktrees | — |
| Claim primitive (conditional, idempotent) | ✔ `tkt claim` / `tkt release` | decides when to call them |
| Leases, heartbeats, "is this agent alive?" | — | ✔ |
| Taking over a stale claim | ✔ `claim --from <actor>` (conditional) | ✔ decides that it is stale |
| Choosing the next ticket | ✔ `list --ready` (a filter, not a scheduler) | ✔ chooses |
| Worktrees, branches, PRs, merges, branch deletion | — | ✔ |
| Change signals | ✔ `changes --wait`, server-sent events in `serve` | consumes them |
| Coordination across machines | — (conflicts are detected after merge) | ✔ one coordinator, or an external lease service |
| Starting and stopping agents, driving Claude | — | ✔ |
| Authentication of web users | — (127.0.0.1, no auth) | the proxy (minirex) |

---

## 3. Setup requirements

| # | Requirement | Why |
|---|---|---|
| S1 | All agents of a factory on one machine MUST work in **one repository**: its main checkout plus `git worktree add` worktrees. Separate clones are separate repositories, with separate locks and feeds. | The lock and the live view live in the repository's git common dir. |
| S2 | Every tkt process MUST see the same local filesystem: the same kernel, no NFS/SMB. Containers MUST mount the repository (common dir and every worktree) at the **same absolute paths** as the host. *Containers are untested.* | SQLite locking needs one kernel. Git records worktree paths as absolute paths, and tkt finds worktrees through them. |
| S3 | All tkt processes on one machine MUST run the **same tkt version**. Upgrade by stopping, replacing the binary, running `tkt migrate` in the control checkout and committing what it changed (the skill, §13), then restarting. | The live store has a schema version. v2 refuses a store from a newer tkt (spec §9.2) instead of rebuilding it in turn. The skill must describe the binary the agents run. |
| S4 | The remote whose merged work should show before `git pull` MUST be named `origin`. | Only `origin`'s default branch is indexed besides local branches (`docs/ledger-design.md` §5.1). |
| S5 | Git is required for branch indexing. Tested with git 2.34. | `for-each-ref`, `merge-base`, `diff-tree`, `cat-file`. |
| S6 | Set `workflow.require_actor: true` in `.tickets/config.yml`. | Without it, an agent with no `TKT_ACTOR` silently records as `$USER`. |

---

## 4. Identity

- **I1** Every agent process MUST set `TKT_ACTOR` to a name that is unique among agents running at the same time.
  - The name SHOULD stay the same for the whole task (one claim, one branch).
  - It SHOULD be unique per run, for example `agent-<task>-<n>`. If a name is reused, the old run's claims look like the new run's.
- **I2** tkt normalises names to `[a-z0-9._-]`, at most 32 characters (lowercased, other characters become `_`). The factory SHOULD pick names that are already normal, so that `assignee` equals `TKT_ACTOR` byte for byte.
- **I3** Humans use their own names. The web server's actor is set by the proxy (spec §6.1).

---

## 5. The interface

Only the forms listed here are part of the contract. Human-readable output is not, and may change in any release.

### 5.1 Commands the factory may rely on

| Command | Purpose |
|---|---|
| `tkt list --json [--ready] [--status s,…] [--assignee a] [--conflicted] [--unmerged] [--branch]` | Find tickets. |
| `tkt show <id> --json [--branch]` | Read one ticket. |
| `tkt log <id> --json` | Its full history. |
| `tkt new <type> --json --title … [--field value …]` | Create. |
| `tkt claim <id> --json [--from <actor>] [--if-rev N]` | Claim, or take over. |
| `tkt release <id> --json [--from <actor>]` | Give up a claim. |
| `tkt update <id> --json --field value … [--if-rev N] [--if field=value,…]` | Change fields. `--if status=open\|review` accepts either value; `--if assignee=` means unassigned. Agents SHOULD use `--add-label`/`--remove-label`: `--labels` replaces the whole list as the live view shows it, removing labels another agent just added. |
| `tkt comment <id> --stdin --json` | Append a comment. |
| `tkt changes --json [--since <cursor>] [--wait <s>] [--ticket <id>]` | Change feed. |
| `tkt sync` / `tkt sync --rebuild` | Refresh / rebuild the live index. |
| `tkt version --json` | Check `contract == 1`. |

### 5.2 Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | Done. | |
| 1 | Error: bad input, not found, or invalid config. | Fix the call; do not retry blindly. |
| 3 | **Conflict.** A condition failed: the ticket changed since you read it, it is claimed by someone else, or a field is conflicted. Nothing was written. | Re-read, decide again, then retry or give up. The error lists what changed. |
| 4 | **Feed reset.** Your cursor is from an older index. | Do a full resync (`list --json`), then continue from the new cursor. |
| 5 | **Busy.** The write lock was not acquired in 15 s (`TKT_BUSY_TIMEOUT_MS` overrides). Nothing was written. | Retry with backoff. |

If the process is killed or times out on the factory's side, the outcome is unknown. Re-read (`show`, `log`) before retrying. `claim` is idempotent, so retrying it is always safe.

### 5.3 JSON shapes (contract 1)

Consumers MUST ignore fields they do not know: new fields are added without a version bump.

**Ticket** (`show --json`):

```json
{
  "id": "20261208-0a1b2c3d",
  "rev": 1834,
  "scope": "live",
  "fields": { "title": "Login fails on Safari", "status": "in-progress", "assignee": "agent-17-1",
              "priority": "P1", "description": "Steps: …" },
  "sets": { "labels": ["ui"], "depends_on": ["20261207-77aa01bc"] },
  "reporter": "tushar",
  "created_at": "2026-12-08T06:10:02.017Z",
  "updated_at": "2026-12-08T07:41:55.120Z",
  "written_by": {
    "status": { "event": "20261208T074155.120Z-agent-17-1-9f2c4e1a", "actor": "agent-17-1",
                "at": "2026-12-08T07:41:55.120Z", "branches": ["agent-17"], "here": false }
  },
  "conflicts": {
    "assignee": [ { "value": "agent-17-1", "actor": "agent-17-1", "event": "…", "branches": ["main"] },
                  { "value": "agent-22-1", "actor": "agent-22-1", "event": "…", "branches": ["origin/main"] } ]
  },
  "comments": [ { "event": "…", "actor": "agent-17-1", "at": "…", "body": "Repro confirmed.",
                  "branches": ["agent-17"], "here": false } ],
  "warnings": []
}
```

- `fields` holds plain current values. Set fields are in `sets`.
- `conflicts[f]` lists every distinct concurrent value. The first entry is the one shown in `fields[f]`.
- `branches`: where the event is. A worktree's branch name; a branch nobody has checked out; or `origin/main`.
- `here`: the event is in the reader's own checkout. `here: false` means *not merged into this branch yet*.

**List item** (`list --json`, an array):
`{ id, rev, fields (without description), sets, conflicts: [field, …], unmerged: bool, updated_at }`.
`unmerged` is true if any event of the ticket is not in the reader's checkout.

**Write result** (stdout, every write with `--json`):
`{ "id", "rev", "event", "path", "changed" }`.
- `changed: false` (and `event: null`) when nothing needed writing. Examples: a claim already held by you, or an update to the values already there.
- `path` is the event file to commit.

**Error** (stderr, with `--json`):
`{ "error": "…", "code": 3, "changes": [ { "rev": 1840, "actor": "agent-22-1", "op": "claim", "summary": "assignee=\"agent-22-1\" status=\"in-progress\"" } ] }`.

**Changes page:**
`{ "cursor": "9f3a1c2e:1840", "reset": false, "rows": [ { "seq", "at", "ticket", "event", "kind": "add"|"remove", "actor", "op", "branch" } ] }`.
- `kind: "remove"` means an event left the live view: discarded, or its branch was deleted.
- Rows are hints. Re-read the ticket before acting.

**Log entry** (`log --json`, an array, oldest first):
`{ event, at, actor, op, parents, set, add, remove, body, branches, here }`.

### 5.4 Files

| Path | Contract |
|---|---|
| `.tickets/<shard>/<id>/<event>.md` | Event files. The factory MUST commit them and MUST NOT create, edit, rename or delete them by hand. |
| `.tickets/.view/<id>.md` | Rendered live state. Read-only, possibly stale. Its `rev` is valid for `--if-rev`. |
| `.tickets/config.yml` | Project config, committed. Writes are validated against the writer's copy. |
| `.claude/skills/tkt/` | The tkt skill for Claude Code (§13), committed. Installed by `tkt init`, replaced by `tkt migrate`. The factory SHOULD NOT edit it: `migrate` overwrites local changes. |
| `<git-common-dir>/tkt/` | Live store. MUST NOT be committed, copied or edited. Deleting it is safe (`sync --rebuild` recreates it, with a feed reset). |

---

## 6. Where writes go

Every write lands as an event file **in the worktree of the process that made it**. Which worktree is therefore a choice with consequences. There are two kinds of write:

| | **Work writes** | **Control writes** |
|---|---|---|
| What | The claim, progress comments, and status changes made while working on a ticket. | Creating tickets, triage, reassignment, takeover, releasing a dead agent's claim, cleanup after an abandoned branch. |
| Who | The agent, from **inside its own worktree**. | The factory or a human, from the **control checkout** (normally the main checkout). |
| Committed | With the agent's code, on its branch. They reach main when the PR merges. | By the factory, to main, explicitly. |
| If the branch is abandoned | They are abandoned with it, the claim included. | Unaffected. |

- **W1** Agents MUST make work writes from their own worktree. Their ticket history then travels in the PR, next to the code it describes.
- **W2** The factory SHOULD make control writes from one control checkout and commit them to main promptly. Uncommitted control writes are visible on this machine only.
- **W3** Writes from `tkt serve` land in the worktree the server was started in (spec §6.1). They are control writes by this definition.

---

## 7. Protocols

Each protocol is a sequence of commands with defined outcomes. "Re-read" means `tkt show <id> --json`.

**P1: pick and claim**
1. Candidates: `tkt list --ready --json`, ordered by priority, then age.
2. For a candidate:
   - create the agent's worktree and branch;
   - inside it, as the agent, run `tkt claim <id> --json`.
3. Exit 0: the ticket is yours, and the claim is an uncommitted file in the agent's worktree.
4. Exit 3: someone was faster. Remove the worktree and branch, then try the next candidate.

Within one machine, two claims on one ticket can never both succeed, whatever worktrees they run in (verified with 12 racing agents). The claim is visible to every tkt process on the machine at once, committed or not.

**P2: work and report**
- Progress: `tkt comment <id> --stdin` (it never conflicts).
- Status changes by the owner SHOULD be conditional on still owning the ticket: `tkt update <id> --status review --if assignee=$TKT_ACTOR`. Exit 3 means it was taken over: stop work on it.
- Any change based on something read earlier MUST pass `--if-rev <rev read>`. The description always requires it.
- Commit ticket files **with the code** they describe:
  - `git add .tickets <code paths>`;
  - always add the whole `.tickets` directory, never a subset of new event files. A partial stage can split an all-or-nothing batch.

**P3: hand off**
1. Push the branch and open the PR.
2. Before removing a worktree, the agent's ticket changes MUST be committed. `git worktree remove` without `--force` refuses a dirty worktree; the factory MUST NOT force it while ticket events are uncommitted, or they are lost.
3. After the worktree is removed, the branch's committed events stay in the live view (verified). The claim cannot be taken by another agent until the branch is merged or deleted.

**P4: close** *(decided: close in the PR)*
- The ticket closes in the pull request:
  - The agent's final commit sets the final status (`closed`) together with the fix.
  - The ticket closes on main exactly when the code merges, and a revert reopens it.
- Until the merge, the live view already shows `closed`, with `here: false` and the branch named. The board marks it *unmerged*. A factory deciding "done" MUST check what is merged:
  - `tkt show <id> --json --branch` run in the main checkout after pulling, or
  - `written_by.status.here` read from there.
- After merging, the factory MUST delete the branch, locally and on the remote. This is mandatory after squash merges, which leave the branch unreachable from main and therefore indexed until it is deleted.

**P5: take over a stale claim**
1. The factory decides the holder is dead. Liveness is its own business.
2. It reads the ticket, noting `rev` R and holder H.
3. From the control checkout: `tkt claim <id> --from H --if-rev R --json`, run with the new agent's `TKT_ACTOR`.
   - It succeeds only if the holder is still H and nothing changed since R.
   - Exit 3 means the "dead" agent did something in the meantime: reconsider.
4. Commit the takeover to main (W2).
5. Either keep the old branch, if its work is useful (it stays live until merged or deleted), or delete it (P6).

If the old agent is in fact alive, its next conditional write (`--if assignee=<itself>`) fails with exit 3, and it MUST stop.

**P6: abandon a branch**
1. Delete the branch, locally and on the remote. Its unmerged events leave the live view, with `remove` rows in the feed. The claim goes too if it lived only on that branch.
2. Re-read the ticket. If it is still assigned to the abandoned agent (its claim had reached main through an earlier merge), release it from the control checkout: `tkt release <id> --from <agent>`. Commit that to main.

**P7: watch for changes**

```
cursor=$(tkt changes --json | jq -r .cursor)
loop:
  tkt changes --since "$cursor" --wait 30 --json   → exit 0: handle rows, store the new cursor
                                                  → exit 4: full resync with list --json, take the new cursor
```

Rows are hints. Re-read before acting, and act with conditions.

**P8: several machines**
- tkt has **no lock across machines**. Two machines can each claim the same ticket successfully. The double claim surfaces when their branches meet on `origin/main` (after fetch) or on merge, as a conflicted `assignee`.
- A factory that spans machines MUST do one of the following:
  - **M1** Issue all claims from one coordinator machine. Other machines only run agents on tickets the coordinator assigned them, through control writes the coordinator pushes.
  - **M2** Hold leases in an external service (for example a Durable Object). It decides; `tkt claim` records the decision.
- Either way, it SHOULD watch `tkt list --conflicted --json` after each fetch, and resolve with a control write. Any write to the field that descends from both values resolves the conflict.

**P9: agent reads in prompts**
- Agents read state with `tkt show <id>`, or `Read .tickets/.view/<id>.md` when calling tkt is inconvenient.
- Before acting on what they read, they pass the `rev` they saw (`--if-rev`).

---

## 8. What tkt guarantees

Each guarantee holds when §3 and §9 are respected. The tests named are in `test/ledger/` today, and will be in `test/contract/` for the tkt commands.

| # | Guarantee | Verified by |
|---|---|---|
| T1 | **One winner per claim on a machine,** across processes and worktrees. Losers get exit 3, and nothing is written. | concurrency › claim race |
| T2 | **No lost writes.** Concurrent writers are serialized; every write builds on every earlier one. | concurrency › 30 concurrent writers |
| T3 | **No torn reads.** A reader, including a plain file read, sees a whole event or none. | concurrency › no torn reads |
| T4 | **Stale writes are refused.** `--if-rev` and `--if` are checked under the lock, against the live view. A conflicted field never satisfies a condition. | live › --if-rev, --if |
| T5 | **Crash safety.** A writer killed mid-write leaves either nothing or a complete event. A batch is all-or-nothing, and the next process rolls back a broken one. `kill -9` releases the lock. | concurrency › crash safety, lock |
| T6 | **Claims survive worktree removal.** Committed events stay live until their branch is merged or deleted. | branches › factory flow |
| T7 | **Merges never conflict in ticket files,** on any merge path (merge, rebase, cherry-pick, squash), even when code conflicts. | git › merge tests |
| T8 | **Concurrent edits are never lost silently.** They are flagged as conflicts after merge. Comments and labels from all sides are kept. | git › two machines; fold › registers |
| T9 | **The live view predicts the merge.** After merging every branch, main's branch view equals it, and merging changes nothing live. | live and branches › merge prediction |
| T10 | **The feed is complete within an epoch.** Every change to the live view gets a row, in order. A new epoch is always signalled (exit 4), never silent. | live › feed |
| T11 | **The record is plain text in git.** Every action is a file *addition* in `git log`; history can be read without tkt. | git › history |

---

## 9. What the factory must do

- [ ] One repository, with worktrees of it; one filesystem; same paths in containers (S1, S2).
- [ ] The same tkt version everywhere on the machine, and the committed skill at that version: `tkt migrate` after every upgrade (S3, §13).
- [ ] `require_actor: true`, and a unique `TKT_ACTOR` per agent run (S6, I1).
- [ ] Never create, edit or delete files under `.tickets/<shard>/` by hand. Never run `git clean`, `git stash -u` or `git reset --hard` while uncommitted ticket events matter. (`git checkout -- .tickets` and plain `git stash` leave new, untracked event files alone.)
- [ ] Claim with `tkt claim` inside the agent's worktree; handle exit 3 (P1).
- [ ] Owner writes conditional on ownership, and edits based on reads conditional on rev (P2).
- [ ] Commit the whole `.tickets` directory together with code; never force-remove a worktree with uncommitted ticket events (P2, P3).
- [ ] Delete branches after merging (always after squash merges), and when abandoning them (P4, P6).
- [ ] Control writes from one control checkout, committed to main promptly (W2).
- [ ] Liveness and takeover with `claim --from … --if-rev` (P5).
- [ ] Across machines: one claim coordinator, or external leases; watch `--conflicted` (P8).
- [ ] Treat feed rows as hints; resync on exit 4; retry with backoff on exit 5 (P7, §5.2).

---

## 10. Limitations that matter for factory operation

These are the limits a factory must design around. The complete list, including the ones that matter less to factories, is [`limitations.md`](limitations.md).

| Limitation | Consequence | What the factory does |
|---|---|---|
| **No lock across machines.** | Double claims are possible across machines. They are detected only when branches meet. | One coordinator or external leases (P8). |
| **The live view is a prediction.** | Statuses from unmerged branches appear live (`here: false`). | Decide "done" or "merged" from the main checkout's branch view (P4). |
| **Uncommitted events live in one worktree.** | `git clean`, `git stash -u`, `git reset --hard` after `git add`, or `git worktree remove --force` discards them (feed rows `remove`). Verified: `git checkout -- .tickets` and plain `git stash` keep them. | Commit before cleanup (P3). |
| **Squash-merged branches stay indexed** until deleted. | Harmless to state, but a later revert on main of that squash commit has no effect while the branch exists. | Delete branches after merge (P4). |
| **Only `origin`'s default branch is visible** besides local branches. | Other machines' pushed but unmerged branches are invisible, including their claims. | Coordinator or leases (P8). |
| **One write lock per repository.** | Writes are serialized at about 30–60 ms each with 1–8 worktrees, so roughly 15–30 writes/s for the whole factory. A writer waits up to 15 s, then exits 5. | Fine for agents. Spread bulk imports out, or ask for `tkt batch`. |
| **Scan cost grows with tickets × worktrees.** | Every command checks every ticket directory in every worktree: about 4.3 ms per worktree per 1,000 tickets (§11). At 20 worktrees and 5,000 tickets that is roughly 0.4 s per command. | Keep worktree count and ticket count within §11, or plan the optimisations in §11. |
| **Each unmerged branch costs git work** after every commit anywhere: about 2 ms per branch. | 50 unmerged branches add about 0.1 s to the first command after each commit. | Delete merged and abandoned branches. |
| **The rendered view is only as fresh as the last tkt run or git hook.** | Agents reading `.view` files may act on stale state. | Act only with `--if-rev` (P9). |
| **Hand edits to event files are not detected** (unless the same event exists elsewhere with different contents). | Silent corruption of history. | Never edit them (§9). A `tkt verify` can be added. |
| **Batch atomicity covers tkt readers only.** | A raw-file reader, or a partial `git add`, can see part of a batch. | Add the whole `.tickets` directory (P2). |
| **The feed is local to a machine** and grows without pruning. | Other machines' changes appear as `add` rows only when pulled or fetched. `sync --rebuild` trims the feed, with a reset. | Treat the feed as a local signal, not a global log; the global log is git. |
| **Ticket ids are 32 random bits a day.** | Two machines creating more than about 100 tickets a day can collide, about 1 in a million a day at that rate. A collision is detected (warning: "independent starts"), not prevented. | Create tickets from the coordinator only, if volume is high. |
| **Clocks.** | A clock far in the future drags later timestamps forward. Order stays correct. | Keep clocks in sync (NTP). |
| **Event file count.** One file per action, so 10,000 tickets × 10 actions = 100,000 files. | git handles it; scan cost is per ticket *directory*, not per file. | Packs (deferred) if file count ever matters. |
| **Containers, reftable repositories, network file systems.** | Untested (containers, reftable) or unsupported (NFS/SMB). | Same host and paths (S2). Report problems. |

---

## 11. Scale envelope (measured)

Measured on this machine (ext4 on NVMe, Bun 1.4.3, disk 99% full), with 1,000 tickets × 10 events each.

| Worktrees | Any command (scan) | Read one ticket | Append |
|---|---|---|---|
| 1 | 4 ms | 4 ms | 28 ms |
| 4 | 17 ms | 17 ms | 41 ms |
| 8 | 38 ms | 42 ms | 64 ms |
| 12 | 51 ms | 55 ms | 206 ms (one run) |

| Branches not checked out | Cost |
|---|---|
| Any command when no ref or HEAD moved | ~4 ms (no git process) |
| Indexing 20 new unmerged branches | ~150 ms, once |
| First command after a commit anywhere | ~2 ms per unmerged branch |

**Within the envelope:**
- up to about 12 worktrees at 1,000 tickets;
- up to about 4 worktrees at 5,000 tickets;
- tens of unmerged branches.

**Beyond it**, before scaling up, measure. Possible optimisations, none of them built:
- trust a worktree's git index and HEAD timestamps between scans;
- let `tkt serve` watch the filesystem and keep the index warm;
- pack closed tickets.

---

## 12. Keeping the contract

- **Version.** `tkt version --json` reports `"contract": 1`.
  - Additive changes (new commands, flags, JSON fields, exit codes for new situations) keep the version.
  - Removing or changing the meaning of anything in §5, §7 or §8 bumps it, with a migration note.
- **Conformance tests.** `test/contract/` exercises every protocol in §7 and every guarantee in §8 through the compiled `tkt` binary, as separate processes in real worktrees. tkt does not ship if they fail. A factory MAY run them against its own setup (for example inside its containers) to check S1–S5.
- **Human output is not an interface.** Factories MUST use `--json`.
- **Changes to this document** go through review together with the matching code and tests.

---

## 13. The tkt skill and the agent instruction card

Agents get two kinds of instructions, from two owners:

| | **The tkt skill** (`.claude/skills/tkt/`) | **The instruction card** (below) |
|---|---|---|
| Owner | tkt: shipped in the binary, installed by `tkt init`, updated by `tkt migrate` | The factory |
| Says | How to use **the tool**: commands, flags, conditions, exit codes, the live view, branches and conflicts, committing, gotchas and limits; full JSON shapes in its `reference.md` | **The workflow**: which tickets to take, when to claim, which status means what, when to commit, when to stop and report |
| Reaches agents | Automatically: it is committed, so every worktree has it, and Claude Code loads it when tickets come up | Through the factory's prompt for each agent |

- **K1** The skill deliberately defines no workflow. It tells Claude to follow the project's or the factory's process, and without one to change tickets only when asked. The factory MUST therefore state its process in each agent's instructions; the card below is the minimum.
- **K2** The factory SHOULD NOT edit the skill to add its rules: `tkt migrate` replaces it. Factory rules belong in the agent prompt or the project's `CLAUDE.md`.
- **K3** After upgrading tkt, the factory MUST run `tkt migrate` and commit the skill with the upgrade (S3), so that agents never read instructions for a different binary.
- **K4** The skill does not grant Claude Code permissions. Unattended agents need `tkt` allowed (for example `Bash(./bin/tkt:*)`) in their permission settings.

Paste this into every agent's instructions, adapted to the factory's process:

```
Tickets (tkt): the tkt skill explains the tool; these are this factory's rules.
- Your name is $TKT_ACTOR. Never change it.
- Read:  tkt show <id> --json   (or Read .tickets/.view/<id>.md: read-only, may be stale)
- Claim: tkt claim <id>         exit 3 = someone else has it: stop, report back
- Write only from your own worktree. Never edit files under .tickets/ by hand.
- Status: tkt update <id> --status <s> --if assignee=$TKT_ACTOR
  If you change something based on what you read: add --if-rev <rev you read>.
- Progress notes: tkt comment <id> --stdin   (never conflicts)
- Exit 3 = changed since you read it: re-read, decide again. Exit 5 = busy: retry later.
- Commit with your code: git add .tickets <your files>   (always the whole .tickets dir)
- Never git clean / git stash -u / git reset --hard while you have uncommitted ticket changes.
```
