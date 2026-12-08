# tkt v2: a git-native event ledger

**Status (2026-12-08):** design decided (roadmap step 3), and its open questions settled (§10). The generic ledger is implemented and verified on its own in `src/ledger/` and `test/ledger/`. tkt itself still uses the v1 one-file-per-ticket format. Moving tkt onto the ledger is step 5, after the web interface and factory additions are specified (step 4).

---

## 1. Aim and requirements

> Store tickets and all past actions that agents and humans took. Tickets are the most compressed, high-entropy form of project state. If they travel with the code (merge and resolve with it), many things get simpler for humans and agents.

Markdown was never the principle. Readable text in git is.

| # | Requirement |
|---|---|
| R1 | Every action is recorded, not only the latest state. |
| R2 | The record lives in the code repository. It is committed with the code, shows in `git log`, and is carried by every branch, merge, rebase and cherry-pick. |
| R3 | It is plain text that humans and agents can read in a diff. That rules out committed binary files and separate storage formats (SQLite, Dolt). |
| R4 | Merging never produces a textual conflict inside ticket data. Concurrent edits of the same field are detected and shown, never silently lost. |
| R5 | Many agents on one machine can read and write at the same time, whether they share one checkout or each have a worktree. No lost updates, no partial reads, conditional writes, change signals. |
| R6 | Several machines cooperate through git alone. No server is required. |
| R7 | An agent can always get the current state of a ticket. |
| R8 | Single binary, no external service, minimal. |

## 2. Decisions

| Question | Decision |
|---|---|
| What is committed? | One immutable markdown file per action (an *event*). tkt never edits or deletes one. Only git operations do (revert, branch switch). |
| What is a ticket's current state? | A deterministic fold over its events. It is not committed: tkt computes it on demand and caches it. |
| How do merges work? | Git merges a directory of new files as a union of both sides, with no merge configuration. The fold handles meaning: comments and label additions accumulate, and concurrent edits of one field are flagged. |
| Where do locking and signalling live? | In a *live store*: SQLite in the repository's git common dir. Every worktree on the machine shares it, and it is never committed. |
| Which view do reads use? | The live view by default: every worktree on this machine, plus committed work on branches nobody has checked out (local branches and `origin`'s default branch, §5.1). `--branch` narrows it to the current checkout. |
| Concurrent edits of one field | The latest write is shown, the others are listed as alternatives, and the field is marked *conflicted*. Conditional writes on a conflicted field are refused. Any later write of that field resolves it. |
| Claims | A conditional write, as in v1 (`--if status=open,assignee=`). Leases and liveness belong to the factory. |
| Role of markdown | Still the format of each event (YAML frontmatter plus a body), because it reads well in a diff. It is no longer the database. |

## 3. Alternatives considered

- **One mutable file per ticket (v1).**
  - Any two branches that change the same ticket produce a textual merge conflict.
  - A ticket's history is a series of rewrites.
  - The lock covers only one checkout.
- **One append-only file per ticket.** It needs `merge=union` in `.gitattributes`, and only works where that setting is honoured. A union merge also has no notion of where one event ends. One file per event needs no configuration. *(Decided: one file per event.)*
- **SQLite or Dolt in the repository.** Binary or foreign format, so diffs are unreadable (R3).
- **Central store (Cloudflare D1, Durable Object).**
  - The record would not travel with the code (R2).
  - tkt would depend on a service (R8).
  - It remains an option as a *coordinator* for claims across machines, owned by the factory.
- **Prior art.**
  - git-bug uses the same operation model, but keeps bugs in separate git refs, so they don't travel inside code commits.
  - Beads uses JSONL plus SQLite in the repository, with one mutable line per issue. Concurrent edits of one issue still have to be merged as text.

---

## 4. The committed record

### 4.1 Layout

```
.tickets/
  config.yml, templates/                    unchanged
  c/                                        shard: one hex digit, a hash of the stream id
    20261208-4f2a91c3/                      stream = one ticket
      20261208T053149.442Z-tushar-9c1e03bd.md
      20261208T061002.017Z-agent1-03bd5c2e.md
      20261208T061455.880Z-agent2-7a40aa11.md
```

The file name starts with the timestamp, so `ls` of a ticket directory lists its history in order. `git log -- <ticket dir>` is the ticket's history alongside the commits that carried it.

### 4.2 Event file

```markdown
---
op: update
actor: agent2
parents: [20261208T061002.017Z-agent1-03bd5c2e]
set:
  status: in-progress
  assignee: agent2
add:
  labels: [ui]
remove:
  labels: [mobile]
---

Taking this; repro confirmed on Safari 17.
```

| Key | Meaning |
|---|---|
| `op` | What happened: create, update, comment, claim, link… The ledger accepts any value; tkt defines its own set. |
| `actor` | Who did it (`TKT_ACTOR`). |
| `parents` | The heads the writer built on (§4.4). |
| `set` | Writes to single-value fields (*registers*). `""` clears a field. |
| `add` / `remove` | Element changes to set-valued fields (labels, links). |
| `body_is` | Optional. Names a register that the body sets, such as `body_is: description`. |
| body | Free text: a comment, a new description, a note on an update. |

- The timestamp appears only in the file name.
- Values are quoted only when YAML would misread them.
- Unknown frontmatter keys are kept, so a newer tkt can add keys.

Here is what a code fix looks like in `git log -p`:

```
commit 9b1c…  fix: debounce login tap handler
 src/auth/LoginButton.tsx                                          | 12 ++--
 .tickets/c/20261208-4f2a91c3/20261208T070211.004Z-agent2-b81e33c0.md | 9 +++
+op: update
+set:
+  status: review
+Fixed by debouncing the handler; see LoginButton.tsx.
```

### 4.3 Identifiers

- **Stream (ticket) ids** have the form `YYYYMMDD-xxxxxxxx`, with 32 random bits. v1 ids such as `20260426-7a23` remain valid, so existing tickets keep their ids.
- **Event ids** have the form `<UTC timestamp to the ms>-<actor slug>-<8 hex>`.
  - Each file is created with an exclusive `link()`, so an existing file is never overwritten.
  - The random part matters. Git treats two *different* files with the same name added on two branches as an add/add conflict (verified). Unique names make that impossible.
  - Identical files on both sides, for example after a cherry-pick, merge cleanly (verified).

### 4.4 Ordering, and the write rule

- **Parents = heads of the live view ∪ heads of this branch.**
  - The live heads record what the writer had seen. After everything is merged, a write that followed another one is ordered after it, not flagged as concurrent.
  - The branch heads keep this branch's own history connected when the other branches are not merged into it.
  - Verified: using live heads alone, branch B on its own would show a false conflict.
- **Hybrid logical clock.** An event's timestamp is `max(now, newest parent + 1 ms)`. Every event is therefore later than everything it built on, even when the writer's clock is slow (verified with a clock one hour behind).
- **Fold order** is topological, with ties broken by id (timestamp first). Because of the clock rule this is also time order. Hand-made events with wrong timestamps still fold in causal order (verified).

### 4.5 The fold

A pure function from a *set* of events to a state:

| Kind | Rule |
|---|---|
| Registers (`set`, `body_is`) | A write supersedes earlier writes to the same field that it descends from. The writes that nobody superseded form the *frontier*. One distinct value means that is the value. Several distinct values mean a conflict: the latest is shown and the others are listed as alternatives. A later write that descends from all of them resolves it. |
| Sets (`add`, `remove`) | Observed-remove: an element is present if some add of it was not seen by a remove of it. A concurrent add beats a remove. Concurrent adds of different labels both survive. |
| Log | All events in fold order: comments, notes, who did what. |
| Partial history | Parents that are not present (events on a branch not merged here) are ignored and listed as `missing`. |

The state depends only on which events are present, not on their order, duplicates, or merge path. Property tests over random multi-replica histories verify that the fold is order-independent, idempotent, commutative and associative.

The fold also warns about:
- one id with two different contents;
- two independent starts in one stream (two writers picked the same ticket id);
- parent cycles.

A conflict, as tkt will show it:

```
status: wontfix   ⚠ conflicted — also "resolved" (agent-a, 20261208T0702…)
```

---

## 5. The live store

**Location:**
- In a git repository: `$(git rev-parse --git-common-dir)/tkt/_tickets.db`, which is `.git/tkt/_tickets.db` in a normal clone. Every worktree of the repository shares the same file.
- Outside git: `.tickets/.live/live.db`.

| Table | Holds |
|---|---|
| `events` | Parsed events, keyed by id. Events are immutable, so each file is parsed once. |
| `present` | Which event files exist in which worktree. |
| `streams` | The live state and `rev` of every ticket. |
| `feed` | The change feed: an event appeared in or left the live view. |
| `worktrees`, `dirs` | Branch per worktree, and directory fingerprints for scanning. |
| `refs` | Branches that are not checked out but still count (§5.1): commit and merge base indexed. |
| `meta` | The feed epoch; a signature of the refs and checked-out HEADs. |

The database also *is* the lock: `BEGIN IMMEDIATE` on this file is the single write lock for the repository on this machine.

It is a cache. If it is deleted, the next command rebuilds it from the files in all worktrees and starts a new feed epoch. Nothing is lost except feed history.

### 5.1 Views

```
               main worktree    worktree A (branch a)    worktree B (branch b)
files          e0               e0 a1                    e0 b1 b2
branch view    {e0}             {e0, a1}                 {e0, b1, b2}
live view      {e0, a1, b1, b2} for everyone on this machine
```

- **The live view is "the ticket once every branch is merged".**
  - Verified: after merging all branches, main's branch view equals the live view recorded before the merge.
  - Merging changes nothing in the live view: no feed entries, same rev.
- **Branches nobody has checked out still count** (decided 2026-12-08). A claim must not vanish because its worktree was removed before the branch was merged. Two kinds of ref are indexed besides the worktrees:
  - every local branch (`refs/heads/*`) not checked out in any worktree;
  - `origin`'s default branch: what `refs/remotes/origin/HEAD` points to, else `origin/main`, else `origin/master`. Merged pull requests land there, so they show after `git fetch`, before `git pull`.

  A branch counts only for **what merging it would bring in**:
  - A branch whose tip is reachable from a checked-out HEAD (or, for a local branch, from `origin`'s default branch) is skipped. Its events are already in that history.
  - Any other branch contributes the event files it *added* since its merge base with the checked-out HEADs and `origin`'s default branch. An event it merely inherited is not its own: if main reverted it, it stays reverted, exactly as a merge would decide.
  - Deleting a branch is how unmerged work is abandoned. The feed reports its events leaving the live view.
  - After a squash merge the branch is not reachable from main, so it stays indexed until deleted. Its events are the same files with the same ids, so the state is the same either way.

  The factory flow, verified end to end:

  | Step | Live status | Indexed refs |
  |---|---|---|
  | agent1 claims in worktree wt1, commits, pushes | review, agent1 | none |
  | factory removes wt1 | review, agent1 | `agent1` |
  | agent2 claims with `--if status=open` | **refused** (exit 3) | `agent1` |
  | PR merged on the remote; `git fetch` | review, agent1 | `origin/main` (it contains `agent1`) |
  | `git pull` | review, agent1 | none |

  Nothing leaves or re-enters the live view at any step. Only uncommitted events are lost with a force-removed worktree.
- **Every event knows where it is.** tkt can say "status: review, on branch feat-x (not on main)".
- **Events written but not yet committed** are in the live view, because they exist in a worktree. If they are discarded (`git clean`, `git stash -u`, `git reset --hard` after `git add`, or `git worktree remove --force`), they leave the live view and the feed reports a `remove`. The files are the truth.

### 5.2 Noticing changes made outside tkt

Git operations, `git worktree add/remove` and deleted files all change files without tkt knowing. On every command tkt:

1. Lists worktrees by reading git's own files (no `git` process).
2. Stats every ticket directory in every worktree.
3. Re-reads only the directories whose fingerprint (mtime in ns, inode) changed. Event files never change, so their names are enough.
4. Reads branch refs from git's files (loose refs and `packed-refs`; `git for-each-ref` for reftable repositories) and compares a signature of them and of the checked-out HEADs with the stored one.
5. Only if the signature changed does it run git: one `for-each-ref --no-merged`, one `merge-base` per unmerged branch, a `diff-tree` for each branch that moved, and one `cat-file --batch` for event contents not indexed yet. Git never fetches over the network for this (`GIT_NO_LAZY_FETCH`).

A directory modified within the last 2 s is always re-read. This is git's "racy timestamp" rule, needed because file systems stamp times in coarse ticks.

Readers take no lock when nothing changed. When something did, the changes are applied under the lock.

---

## 6. Guarantees

| # | Guarantee | How |
|---|---|---|
| G1 | **Event files are atomic and durable.** A reader (tkt, or an agent's plain `Read`) sees a whole event or none. | Temp file → fsync → `link()` → fsync of the directory. New directories are fsynced too. Temp names start with `.`, so scanners skip them. |
| G2 | **One write lock per repository**, across every worktree and process on the machine. The OS releases it when the holder dies, including `kill -9`. | SQLite `BEGIN IMMEDIATE` on the shared live store. Writers wait up to 15 s. |
| G3 | **Conditional writes.** `ifRev`, `ifFields`, `create`. A stale write is refused (exit 3) with a list of what changed since. A conflicted field never satisfies a condition. | Checked under the lock, after scanning, against the live view. |
| G4 | **`rev` means "changed since you read it".** It is the feed position of the ticket's last change in the live view, so it changes on every change. It keeps increasing even across rebuilds, so an old rev never matches again. | The feed sequence carries over when the store is rebuilt. |
| G5 | **Batches are all-or-nothing.** Every condition is checked before any file is written. If the writer crashes part-way, the next tkt process rolls back the written files. | A journal in the live store dir lists the files being written. Under the lock, a journal whose events never reached the feed is undone. |
| G6 | **A crashed single write is rolled forward.** A file that was written but not indexed is picked up by the next scan. | One file is atomic on its own. |
| G7 | **Change feed and wait.** `changes(since)` returns what changed after a cursor (`epoch:seq`). A changed epoch means "re-read everything" (exit 4). `wait(cursor)` blocks until something changes. | `feed` table. `wait` polls the feed every 50 ms and rescans the files every second. |
| G8 | **Merges are safe on every path.** Merge (ort and recursive), rebase, cherry-pick, squash: ticket files never conflict, even when code does. Event ids survive rebases, so the fold is unchanged. | Unique immutable files, plus a fold over sets. |
| G9 | **Across machines,** concurrent edits surface after `git pull` as flagged conflicts, never as lost data. Comments and labels from both sides are kept. A later write settles the conflict for everyone who merges it. | There is no lock across machines; that is the factory's coordinator's job. |
| G10 | **Committed work stays live until its branch is merged or deleted**, even after its worktree is removed or switched to another branch. A merge or revert on main is respected. | Local branches and `origin`'s default branch are indexed by what they added since their merge base (§5.1). |

---

## 7. Current state for agents (R7)

Reading the current state as a plain file is no longer the primary way. That is the compromise accepted for concurrency and for travelling with git. In its place:

1. **`tkt show <id>`**: authoritative. It folds on the fly in about 20 ms at 1,000 tickets.

2. **Rendered view: a cache, planned for step 5.**
   - Whenever the live index changes, tkt renders each changed ticket's live state to `.tickets/.view/<id>.md` (gitignored) in every worktree, so an agent can `Read .tickets/.view/<id>.md`.
   - One copy per worktree (decided): no symlinks, and an agent confined to its own worktree can still read it. Every copy shows the live view, so they are identical.
   - Each rendered file states the `rev` and heads it was rendered from.
   - It is only as fresh as the last tkt command. `tkt init` installs `post-checkout`, `post-merge` and `post-rewrite` git hooks that run `tkt sync`, so git operations refresh it too.
   - Stale reads are harmless under the v1 principle "stale reads are allowed, stale writes are rejected". An agent that acts on what it read passes `--if-rev`.

3. **Packs: the "merge events together" idea, deferred.**
   - `tkt pack <id>` would replace a ticket's event files with one file that contains the same events verbatim: ids, parents and bodies. Because the events keep their ids, the fold is unchanged.
   - A branch that still has the individual files merges cleanly. Git applies the deletion on one side next to additions on the other (verified), and the fold drops duplicate events by id.
   - A pack is deliberately *not* a snapshot of state. A snapshot is a second source of truth that can disagree with the events.
   - The only reason to pack is file count, for example closed tickets on main.

---

## 8. tkt on the ledger (preview of steps 4–5)

*Superseded by the step-4 spec, `docs/tkt-v2-spec.md`, and the factory contract, `docs/factory-contract.md`. Kept for the record.*

| v1 | v2 |
|---|---|
| `tkt new` | Event `op: create` with `set` (fields) and `body_is: description`; condition `create`. |
| `tkt update --status …` | `op: update` with `set`. |
| `--labels a,b` | Computed as `add`/`remove` against the current labels. |
| `--description …` (needed `--if-rev`) | `op: update` with `body_is: description`. Still needs `--if-rev`. |
| `tkt comment` | `op: comment` with a body. Never conflicts. |
| Claim (`--if status=open,assignee=`) | Same: a conditional write. Refused while either field is conflicted. |
| `rev` | Now a feed position: larger numbers, still opaque. Read it, pass it back. |
| `list`, `query`, `report` | A `tickets` table materialized from live states, or from branch states with `--branch`. |
| Exit codes 3 and 4 | Unchanged. |
| `tickets.db` in `.tickets/` | Replaced by the live store in the git common dir. |

**Migration.**
- Each v1 ticket file becomes one `create` event (fields plus description) and one `comment` event per comment, keeping its original author and timestamp, all in one commit.
- The v1 history stays in `git log` of the old paths.
- Ids are unchanged.

---

## 9. Verification

Run with `bun test test/ledger`: 73 tests, all passing in three consecutive full-suite runs alongside the 27 v1 tests. Every multi-process test runs each operation in its own OS process, as concurrent agents would. `test/ledger/driver.ts` performs one ledger operation per process.

| Area | Assumption | Test |
|---|---|---|
| Format | Every value round-trips exactly: YAML-special, multi-line, unicode, lone surrogates; plus 500 random events. Malformed files are rejected. CRLF and BOM are tolerated. | `event.test.ts` |
| Merge (git) | Different new files in one directory merge cleanly by merge (ort, recursive), rebase, cherry-pick and squash. | `git.test.ts` › different new files… (5 tests) |
| Merge (git) | With a real code conflict, only the code file conflicts. | `git.test.ts` › with a real code conflict… |
| Merge (git) | An identical file added on both sides is clean. The same name with different content conflicts. | `git.test.ts` › the same event file… / the same name… |
| Merge (git) | Deleting on one side while adding on the other is clean (packs rely on this). | `git.test.ts` › deleting files on one side… |
| Merge (fold) | The state depends only on the set of events: any order, duplicates, merge order. | `fold.test.ts` › convergence (4 property tests) |
| Merge (fold) | Concurrent field edits are flagged; agreeing edits are not; different fields merge; a descendant write resolves; observed-remove sets. | `fold.test.ts` › registers, sets |
| Write rule | Parents = live ∪ branch heads gives no false conflict before or after a merge; live heads alone would. | `fold.test.ts` › partial histories; `live.test.ts` › live view = union… |
| History | Every action is a file *addition* in `git log` (never M/D). The fixing commit carries both the code and the ticket change. `git log <ticket dir>` is the ticket's history. | `git.test.ts` › history… |
| History | Rebase, squash and cherry-pick keep event ids and state. `git revert` undoes the ticket change together with the code. | `git.test.ts` › rebase…, git revert… |
| Machines | Two clones edit offline; `git pull` is clean; the conflict is flagged; both comments and both labels are kept; a conditional write on the conflicted field is refused; a later write settles it on both machines. | `git.test.ts` › two machines… |
| Two layers | One live store per repository, in the git common dir, shared by worktrees; working trees stay clean. | `live.test.ts` › the live store lives… |
| Two layers | The live view predicts the merge result, and merging changes nothing live. | `live.test.ts` and `concurrency.test.ts` |
| Worktrees | Branch switches, worktree removal, deleted and malformed files are detected and reported. | `live.test.ts` › branch switches…, files deleted… |
| Branches | Factory flow: a claim survives removal of its worktree; a second claim is refused; after the remote merge and `git fetch` only `origin/main` is indexed; after `git pull` nothing is; no feed entries throughout. | `branches.test.ts` › factory flow |
| Branches | Shared checkout: work committed on a feature branch stays live on main; a write on main builds on it; deleting the branch abandons it, with a feed entry. | `branches.test.ts` › shared checkout |
| Branches | A merged branch is not indexed, so a revert on main takes effect. An unmerged branch contributes only what it added, so an inherited event main reverted stays reverted, and the live view still equals the merge result. | `branches.test.ts` › a merged branch…, an unmerged branch… |
| Branches | Squash merge, unrelated history, missing `origin/HEAD`, loose and packed refs matching `git for-each-ref`, a malformed committed event, 12 processes indexing a fetched branch at once. | `branches.test.ts` |
| Locking | A lock held in one worktree blocks writers in another, not readers. A holder killed with `kill -9` releases it. | `concurrency.test.ts` › one write lock… |
| Concurrency | 12 agents in 4 worktrees race to claim: exactly 1 wins, 11 get exit 3. | `concurrency.test.ts` › claim race |
| Concurrency | 30 concurrent writers in 3 worktrees: nothing lost, revs distinct, one causal chain, no conflict on any branch. | `concurrency.test.ts` › 30 concurrent writers |
| Concurrency | 40 concurrent creates; 20 processes on a cold, never-used store. | `concurrency.test.ts` |
| Atomic writes | A raw-file reader during 20 concurrent writes never sees a partial file. | `concurrency.test.ts` › no torn reads |
| Crash safety | Killed after writing, before indexing → rolled forward. Killed mid-batch → rolled back by the next process; the batch then succeeds. | `concurrency.test.ts` › crash safety |
| CAS and feed | `rev` changes on every change; stale `ifRev` is refused with the changes listed; `ifFields`; create-once; batch conditions are all-or-nothing; feed paging; reset after rebuild with revs still increasing; `wait` wakes on another process's write. | `live.test.ts` |
| Clock | A writer whose clock is an hour behind still orders after what it saw. | `live.test.ts` › slow clock |
| No git | Works in a plain directory. | `live.test.ts` › works without git |

**Cost.** Measured with 1,000 tickets × 10 events, checked out in 4 worktrees (40,000 files), on ext4/NVMe:

| Operation | Time |
|---|---|
| First open (index everything) | 0.9–2.0 s, once |
| Any command when nothing changed (scan) | 15–18 ms |
| Read one ticket, live or branch | ~19 ms |
| List all tickets | ~18 ms |
| Append (lock + scan + 2 fsyncs + commit) | 38–55 ms |
| Rebuild from files | 0.9–1.5 s |

Scan cost grows with tickets × worktrees.

Branches, measured with the same 1,000 tickets in one checkout, plus 20 unmerged branches that each added one event:

| Operation | Time |
|---|---|
| Any command when no ref or HEAD moved | ~4 ms |
| Index 20 new unmerged branches | ~150 ms, once (10,020 index rows) |
| First command after a commit anywhere (HEADs moved) | ~40 ms (about 2 ms per unmerged branch) |
| First command after one branch moved | ~55 ms |

Indexing a branch costs what the branch *changed*, not the size of the ledger. An earlier version that indexed every event of every branch took 2.5 s and 210,000 rows for the same 20 branches.

---

## 10. Limits and open questions

**Limits (accepted for now).** The user-facing list of every tkt limitation is [`limitations.md`](limitations.md); this section keeps the design reasoning.
- **No lock across machines.** Conflicts between machines surface at merge time as flagged fields. Live claims across machines need a coordinator: the factory's job, for example a Durable Object.
- **Uncommitted events live in one worktree.** Discarding them (`git clean`, `git stash -u`, `git reset --hard` after `git add`, or `git worktree remove --force`) removes them, reported in the feed. This is by design: files are the truth. Committed events survive while their branch exists (§5.1).
- **Only `origin`, and only its default branch.** Other remotes, and other branches of `origin`, are not indexed: stale remote branches would keep abandoned work live. They could become opt-in.
- **Squash-merged branches stay indexed until deleted.** This is harmless (same events), but it costs index rows, and a later revert on main of that squash commit would not take effect while the branch exists. Factories should delete branches after merging.
- **Partial clones.** Event contents missing locally are skipped with a warning, never fetched.
- **Batch atomicity covers tkt readers only.** An agent reading raw files mid-batch, or a human staging only some of a batch's files, can see part of it.
- **Event files must not be edited by hand.** tkt notices a changed copy only when the same id exists elsewhere with different content. A `tkt verify` that re-reads every file can be added.
- **A clock far in the future** pulls later timestamps forward with it. The order stays correct, but the timestamps look odd. tkt should warn about events dated more than a day ahead (not implemented).

**Decided (2026-12-08), all of the step-3 open questions:**
1. **Ticket id width: 32 random bits** (`YYYYMMDD-8hex`). Safe up to about 100 tickets a day. Collisions are detected (§4.5), not prevented.
2. **Rendered view: one copy per worktree** at `.tickets/.view/` (§7).
3. **Branches that are not checked out: option (b) plus `origin`'s default branch.** Implemented and verified (§5.1, §9). The question as it was put:

   **Branches that are not checked out.** The live index is shared by all worktrees, but it indexes the *files on disk* in each worktree, not git refs. Events that exist only in the commits of a branch no worktree has checked out are invisible. Reproduced with the real code:

   | Step | Live status |
   |---|---|
   | t1 agent1 claims in worktree wt1 | in-progress, agent1 |
   | t2 agent1 commits, pushes branch `agent1` | review, agent1 |
   | t3 factory removes wt1 (branch `agent1` still exists) | **open** |
   | t4 agent2 claims with `--if status=open` | **succeeds**: double claim |
   | t5 PR merged on the remote; `git fetch` | open |
   | t6 `git pull` on main | review, agent1 |

   The same cause hides ticket changes on a feature branch in a shared checkout once you switch back to main, and teammates' pushed branches are never visible. Options:
   - (a) Keep as is. Factory rule: never remove a worktree before its branch is merged into a checked-out branch.
   - (b) Also index local branches (`refs/heads/*`). Deleting a branch becomes the "abandon this work" signal.
   - (c) Also index remote-tracking branches. Shows other machines' pushed work after `git fetch`. Stale remote branches keep abandoned changes live.

   Chosen: (b) plus the remote's default branch (`origin/main`), where merged PRs land.

---

## 11. Code map

| File | Role |
|---|---|
| `src/ledger/event.ts` | Event format, ids, timestamps, shards, validation. |
| `src/ledger/fold.ts` | DAG, topological order, registers, sets, conflicts. Pure. |
| `src/ledger/git.ts` | Find the repository, common dir, worktrees and refs without running `git`; batch helpers (`cat-file`, `diff-tree`, `merge-base`, `for-each-ref`) for when a ref moved. |
| `src/ledger/fsutil.ts` | Atomic, durable writes; durable `mkdir -p`. |
| `src/ledger/ledger.ts` | Live store: scan of worktrees and branches, views, conditional writes, batches with journal, feed, wait, rebuild. |
| `test/ledger/` | Tests above; `driver.ts` runs one operation per process; `helpers.ts` sets up repositories. |

The ledger knows nothing about tickets: no fields, enums or config. tkt (and later Board-style channels and threads) are layers on top: a thread is a stream, and a message is an event.
