# Workstreams and journals: design

**Status (2026-12-28):** built: all seven steps of §14. The open questions are settled (§15), and shapes were added at your request (§4.6). Where the build settled a detail, this text now says what was built. User-facing docs: `user-guide.md` §12, `limitations.md` §14, the skill.

---

## 1. The problem

Several sessions often work at once on one project. Each works on part of a larger story, for example "add authentication". The story has phases. Work on it turns up bugs, design mistakes and missing tests, and agents file those as tickets. Everything else the agent knows about the story is lost when the session ends:
- where each phase stands;
- what depends on what;
- what was decided, and why;
- the test plan and the latest results;
- which documents in the repository matter.

The user then has to ask again, or dig it out of the plan documents.

There are three things to read today, and none fits this job:

| | What it holds | How it changes | When a person reads it |
|---|---|---|---|
| **Tickets** | One issue each | Updated in place | Already in tkt |
| **Docs** (plan, design, implementation plan) | Everything, in detail: hundreds of lines | Rewritten by the agent | Only for a specific, detailed question |
| **Journal** (for example `STUDIO-JOURNAL.md`) | One entry per finished step, in order | Appended | Rarely in full: it is a history, not a state |
| **Missing: a workstream** | Where the story stands *now*: goal, phases, decisions, tests, next steps, its tickets | Updated a few fields at a time | **First**, in a minute or two |

A journal kept as a Markdown file is also expensive for agents. The dd-endpoints-golang studio journal has 48 entries in 97 KB. Each figure below uses about 4 bytes per token:

| What the agent reads | Size | Tokens |
|---|---|---|
| The whole file | 97 KB | ~24,000 |
| Every entry's headline (number, date, title) | 3.3 KB | ~900 |
| One entry | ~2 KB | ~500 |

An agent that wants "the last two steps", or "every test run that failed", must read the whole file, or guess with grep.

## 2. Requirements

| # | Requirement |
|---|---|
| W1 | **In git, with the code**: tkt's main proposition. Workstreams and journals are committed text, travel with branches, merge without textual conflicts, and show in `git log`. |
| W2 | **Many sessions at once**, in one checkout or in worktrees. No lost updates. Concurrent edits of the same thing are shown, never silently dropped. |
| W3 | **A workstream is updated in place; a journal is append-only and queryable.** Entries are queried by number, by range, after a number, by date, by kind and by words. |
| W4 | **Cheap in tokens.** A write sends only what changed. A read returns only what was asked for. Headlines come first, full entries on request. |
| W5 | **The model chooses the shape.** tkt does not fix a schema. The shape may change with the phase of the work: design updates look different from test updates. |
| W6 | **Few tools.** One write and one read, for the CLI and for MCP alike. Capturing context must be one quick call. |
| W7 | **People see it in the web interface**, live. |
| W8 | **Minimal.** Reuse the ledger, the live store, the query snapshot, reports and the event stream. No new storage engine. |

## 3. Decisions

| Question | Decision |
|---|---|
| Name | **Workstream**, CLI noun `ws`. "Livestream" suggests video. "Stream" alone is already the ledger's word for a ticket's events. Your context hub already calls these workstreams (`WS-*.md`). |
| What is a workstream? | A name (`auth`, `notify-service`) with three parts. A **state** is one JSON document, updated in place. A **ticket set** holds the story's tickets. A **journal** is a numbered list of JSON entries. A name may have only a journal. |
| Storage | A second ledger rooted at `.tickets/ws/`, with the same event files and the same fold machinery. It gets its own live store, `.git/tkt/_tickets_ws.db`, created automatically from the root's path. |
| State updates | **JSON merge patch (RFC 7386)**: send only the keys that changed. Objects merge, while arrays and scalars replace, and `null` deletes. tkt treats every leaf as a register. Concurrent edits of different leaves merge cleanly. Concurrent edits of one leaf are flagged, as ticket fields are. |
| Journal entries | One immutable event per entry, numbered `n` = 1, 2, 3… per journal. They are never edited: a correction is a new entry. |
| Shape | Free JSON. tkt reserves a few keys: `title`, `status`, `summary` and `shape` in the state, and `title`, `kind` and `tickets` in entries. It recognises only one thing everywhere: **ticket ids**, which it shows with their live status. |
| Standards | Optional **shapes** (§4.6): JSON files in the repository, `.tickets/shapes/`, that require keys without banning others. A few built-in starter shapes. Never read from a home directory or any global place. |
| Write | One command, `tkt record NAME`, and one MCP tool, `record`. In one atomic step it writes an optional journal entry, an optional state patch and optional ticket set changes. |
| Read | `tkt ws [NAME]` for the state, `tkt journal [NAME]` for entries, and one MCP tool, `read`, that takes the same options as JSON. |
| MCP | Optional. `tkt mcp` speaks MCP over stdio, and `tkt serve` also answers MCP at `api/mcp`. It exposes two tools, for workstreams only: tickets stay on the CLI. |
| Web | A Workstreams page and one page per workstream: the rendered state, its tickets with progress, and the journal with filters. Read-only at first. |

## 4. Concepts

### 4.1 Names

Lowercase letters, digits, `-` and `_`, starting with a letter or digit, at most 64 characters: `auth`, `notify-service`, `studio`. The name is the namespace: the `auth` state, the `auth` ticket set and the `auth` journal belong together. A project-wide journal, like the studio journal, is a name with only a journal.

### 4.2 The state

One JSON object: the story's summary as it is now, written for a person who has two minutes.

| Reserved key | Meaning | Used by tkt for |
|---|---|---|
| `title` | One line naming the story. Required when the state is first written. | Lists, the web page heading |
| `status` | One short word, chosen freely. `active`, `design`, `testing`, `blocked`, `paused` and `done` are suggestions. | Lists. `done` and `dropped` are hidden unless `--all` is given. |
| `summary` | One to three sentences: where it stands. | Lists, the report |
| `shape` | Optional: the name of the shape this state follows (§4.6). | Checks on write |

Every other key is the agent's choice: `goal`, `phases`, `decisions`, `design`, `tests`, `risks`, `docs`, `next`, or anything else that helps. Any ticket id, anywhere in the document, is shown with that ticket's current status. An object whose values contain ticket ids, such as one phase, also gets a small "3 of 5 done".

### 4.3 The ticket set

The tickets that belong to the story, as a ledger set (`add`/`remove`, observed-remove). Two sessions adding different tickets concurrently both survive. tkt computes progress from it, so progress is never stale: "9 of 12 done; open: 2, one of them Critical". Pins stay what they are: personal, local, uncommitted lists of tickets to come back to. A workstream's ticket set is the shared, committed "holding set".

### 4.4 The journal

A numbered list of entries. Each entry is a JSON object with a few reserved keys:

| Key | Meaning |
|---|---|
| `title` | Required. One line: what happened. This is the headline that listings show. |
| `kind` | Optional slug chosen by the agent: `step`, `decision`, `test-run`, `finding`, `design-review`… It is used to filter, and to see which shapes a journal already uses. |
| `tickets` | Optional list of ticket ids the entry is about. A ticket's page links back to it. |

Everything else is free. tkt adds `n` (the number), the time and the actor.

### 4.5 The shape is the model's choice

Current models produce good structured objects. A fixed schema would be too rigid for one phase and too thin for the next, and every new need would mean a tkt release. tkt therefore stores any shape and interprets almost nothing. The skill (§11) tells the agent so, and gives it a few rules that keep the result readable:
- **Write for the reader.** The state is what a person reads first. Keep it a summary, and link to details: a path in the repository, a journal entry number, a ticket id.
- **Let the shape follow the work.** While designing, a `design` section holds the options and the open questions. While testing, a `tests` section holds suites, results and coverage. Once a section stops helping, delete it (`null`).
- **Send only what changed.** A patch of three leaves costs about 50 tokens. Rewriting the whole state costs about 1,500.
- **Use objects keyed by stable names for collections that change one item at a time**, such as phases, test suites and decisions. An array is a single value, so two sessions that edit one array conflict.
- **Keep the same shape for the same kind** within a journal. `tkt journal NAME --kinds` shows the kinds used so far and their keys.

### 4.6 Shapes: a standard when you want one

Freedom is the default, but a user or a team may want every workstream of a kind to carry the same core: always a goal, phases with a status, and next steps. A **shape** says what must be there. It does not say what may not be.

**Where shapes live: only in the repository.**
- `.tickets/shapes/<name>.json` is committed with the code, like `config.yml` and the report templates. The repository owns its standards, and every clone, worktree and machine checks against the same rules.
- **Built-in starter shapes** are embedded in the binary: `feature` (goal, phases, decisions, tests, next steps), `investigation` (a question, hypotheses, findings, a conclusion) and `migration` (from, to, steps, verification, rollback).
- A file in `.tickets/shapes/` with the same name replaces a built-in one, as with report templates. To start from a built-in shape, save its JSON there and edit it: `tkt ws --shape feature --json > .tickets/shapes/feature.json`.
- `.tickets/shapes/default.json`, if present, applies to every workstream that names no shape.
- Nothing is read from a home directory or any other global place. Standardising across projects means committing the same files in each of them.

**A shape file:**

```json
{
  "description": "A feature delivered in phases: goal, phases, decisions, tests, next steps.",
  "check": "warn",
  "state": {
    "required": ["goal", "phases", "next"],
    "properties": {
      "phases": { "type": "object", "additionalProperties": {
        "type": "object", "required": ["name", "status"],
        "properties": { "status": { "enum": ["todo", "in-progress", "testing", "done", "dropped"] } } } },
      "next": { "type": "array", "items": { "type": "string" }, "maxItems": 7 }
    }
  },
  "kinds": {
    "test-run": { "required": ["title", "suite", "passed", "failed"] },
    "decision": { "required": ["title", "chosen", "why"] }
  },
  "example": { "goal": "…", "phases": { "p1": { "name": "…", "status": "todo" } }, "next": ["…"] }
}
```

- `state` and each entry of `kinds` are JSON Schema, in the subset tkt checks: `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`, `pattern`, `minLength`/`maxLength`, `minItems`/`maxItems`, `minimum`/`maximum` and `if`/`then`/`else`.
- **Open by default.** As in JSON Schema, keys the shape does not list are allowed. A shape that requires `goal`, `phases` and `next` still lets the agent add `risks`, or a `design` section while designing.
- `kinds` constrain journal entries by their `kind`. A kind the shape does not list stays free.
- `example` (and `entry_examples`, by kind) is what guides the agent: models follow a sample more reliably than a schema, and it costs few tokens.
- `display` (added after the first build) tells the web page how to draw workstreams of this shape: per section a view (`steps`, `list`, `table`, `checklist`, `bullets`, `links`, `fields`, `text`), the item keys used as headline and status, and the dashboard column; extra status words with their colour; a colour per journal kind. It is a separate block, not JSON Schema extension keywords, so the schema stays plain and a typo in a hint is caught when the shape loads. Presentation stays the repository's decision and out of the state, so the agent's freedom is unchanged.

**A workstream chooses its shape** with `"shape": "feature"` in its state; otherwise `default.json` applies, if the repository has one; otherwise the state is free.

**How strict**, set by `check` in the shape:

| `check` | On `tkt record` |
|---|---|
| `guide` | No checks. The shape is only shown to the agent. |
| `warn` (the default, and the built-in shapes) | The write is made. Problems come back as warnings with their paths: `phases.p2.status: must be one of todo, in-progress, …`. |
| `enforce` | The write is refused, and every problem is listed, so the agent can fix them all in one retry. |

- The check runs on the **state after the patch**, not on the patch, so small patches keep working.
- **Reads are never blocked.** A merge, or a shape edited later, can leave a state that breaks its shape. `tkt ws NAME` and the web page then list `shape_problems`, and the next write can fix them.
- Changing a shape rewrites nothing. Old states are judged against the new rules when read.

**What the agent sees:** `tkt ws NAME` names the shape and its check. `tkt ws --shapes` lists the shapes, and `tkt ws --shape NAME` prints one: rules and examples, a few hundred tokens, read once. The skill says: *if a workstream has a shape, follow it for the keys it names; beyond them you are free, as before.*

## 5. What it looks like: an authentication story

**At the start (design phase)**, the agent creates the workstream with one call:

```bash
tkt record auth --stdin <<'EOF'
{
  "state": {
    "title": "Authentication: email login, refresh tokens, SSO",
    "status": "design",
    "summary": "Design agreed except refresh-token rotation; phase 1 starts next.",
    "goal": "Users sign in with email or company SSO; sessions survive restarts.",
    "phases": {
      "p1": { "name": "Email login", "status": "todo" },
      "p2": { "name": "Refresh tokens", "status": "todo" },
      "p3": { "name": "SSO (OIDC)", "status": "todo", "after": ["p2"] }
    },
    "decisions": {
      "token-storage": { "decision": "Refresh token in an httpOnly cookie, access token in memory",
                         "why": "No token is readable by page scripts" }
    },
    "design": { "open": ["Rotate the refresh token on every use?"], "doc": "docs/auth-design.md" },
    "next": ["Start p1: login form and /api/login"]
  },
  "entry": { "kind": "decision", "title": "Refresh token goes in an httpOnly cookie",
             "options": ["localStorage", "httpOnly cookie", "in memory only"],
             "chosen": "httpOnly cookie", "why": "XSS cannot read it; survives reloads" }
}
EOF
```

**Weeks later (testing phase)**, the agent sends a patch. Notice what changed:
- `design` is gone;
- a `tests` section appeared;
- two phase statuses moved;
- the failing test's ticket joined the set.

```json
{
  "state": {
    "status": "testing",
    "summary": "Email login and refresh tokens done; the SSO suite passes 41 of 43 on staging.",
    "phases": { "p2": { "status": "done" }, "p3": { "status": "testing" } },
    "design": null,
    "tests": {
      "sso-e2e": { "suite": "test/e2e/sso", "last": "41/43 on staging, 2026-12-30", "failing": ["20261230-77aa01bc"] },
      "unit": { "coverage": "84% of src/auth" }
    },
    "next": ["Fix 20261230-77aa01bc", "Re-run sso-e2e"]
  },
  "entry": { "kind": "test-run", "title": "sso-e2e on staging: 41 of 43 pass",
             "passed": 41, "failed": 2, "commit": "9b1c2d3", "tickets": ["20261230-77aa01bc"] },
  "tickets": { "add": ["20261230-77aa01bc"] }
}
```

**A new session, or the user, catches up**:

```
$ tkt ws auth
auth · Authentication: email login, refresh tokens, SSO                 testing · rev 9
Email login and refresh tokens done; the SSO suite passes 41 of 43 on staging.
Tickets: 7 of 9 done · open: 20261230-77aa01bc (Major, open), 20261229-0c1d2e3f (Minor, in-progress)
Updated 2026-12-30 14:02 by claude-auth · journal: 17 entries, last #17 "sso-e2e on staging: 41 of 43 pass"

goal: Users sign in with email or company SSO; sessions survive restarts.
phases:
  p1: Email login · done
  p2: Refresh tokens · done
  p3: SSO (OIDC) · testing · after p2
decisions:
  token-storage: Refresh token in an httpOnly cookie, access token in memory
    why: No token is readable by page scripts
tests:
  sso-e2e: test/e2e/sso · 41/43 on staging, 2026-12-30 · failing: 20261230-77aa01bc (open)
  unit: coverage 84% of src/auth
next:
  - Fix 20261230-77aa01bc
  - Re-run sso-e2e

$ tkt journal auth --last 3
#17  2026-12-30 14:02  claude-auth  test-run   sso-e2e on staging: 41 of 43 pass
#16  2026-12-30 11:40  claude-auth  step       p2: refresh tokens done
#15  2026-12-29 18:05  claude-ui    finding    Login button double-submits on slow networks

$ tkt journal auth 15 --json        # one entry in full, only when needed
```

That is about 400 tokens for the whole picture, and the human sees the same thing on the workstream's web page.

## 6. Storage

### 6.1 Layout

```
.tickets/
  ws/                                   a second ledger, same machinery as tickets
    3/s.auth/                           the state and ticket set of "auth"
      20261228T101500.112Z-claude-auth-1c2d3e4f.md
      20261230T140210.551Z-claude-auth-77b0c1d2.md
    a/j.auth/                           the journal of "auth"
      20261228T101500.113Z-claude-auth-9a8b7c6d.md
```

- Inside the ledger, the stream ids are `s.<name>` for the state and `j.<name>` for the journal. The prefixes keep the two apart. They need no change to the ledger's stream id rule.
- The ticket ledger scans only one-hex-digit directories under `.tickets/`, so it never sees `ws/`.
- The existing commit convention, `git add .tickets`, already covers workstreams.
- `ls .tickets/ws/*/j.auth/` lists a journal in order.

### 6.2 A state update

```markdown
---
op: update
actor: claude-auth
parents: [20261228T101500.112Z-claude-auth-1c2d3e4f]
add:
  tickets: [20261230-77aa01bc]
---

{
  "status": "testing",
  "phases": { "p2": { "status": "done" }, "p3": { "status": "testing" } },
  "design": null,
  "next": ["Fix 20261230-77aa01bc", "Re-run sso-e2e"]
}
```

The body is the patch exactly as it was sent: pretty-printed JSON in the order the agent wrote it. The diff in `git log -p` therefore shows what changed, not the whole document again. The ticket set uses the ledger's own `add` and `remove`.

### 6.3 A journal entry

```markdown
---
op: entry
actor: claude-auth
n: "17"
---

{
  "kind": "test-run",
  "title": "sso-e2e on staging: 41 of 43 pass",
  "passed": 41,
  "failed": 2,
  "commit": "9b1c2d3",
  "tickets": ["20261230-77aa01bc"]
}
```

**Why JSON and not YAML in the body:**
- models write JSON reliably;
- it round-trips exactly, with none of YAML's type surprises;
- SQLite can query it with `json_extract`.

Long prose does not belong here. It belongs in a repository document that the entry names.

### 6.4 The fold: patches to a state

The state is the fold of the state stream's events, a pure function like the ledger's:
- **Leaves are registers.** A leaf is a scalar or an array, at a path such as `phases.p3.status`. A write to a path supersedes the earlier writes to that path, or below it, that it descends from.
  - One distinct value on the frontier is the value.
  - Several distinct values mean a **conflict**. The latest value is shown and the others are listed, as with ticket fields: `phases.p3.status: testing ⚠ also "done" (claude-b, 2026-12-30 13:58)`.
  - A later write of that path resolves the conflict.
- **`null` deletes a subtree.** It deletes everything at or below its path that the event descends from. A concurrent write below that path, which the delete did not see, survives. This is the same "a concurrent add wins" rule that labels follow.
- **Replacing an object with a scalar, or a scalar with an object**, supersedes what was there, by the same rule.
- **Key order** is the order in which keys first appeared. Any key is allowed. Paths are shown with dots, and a key that itself contains a dot is escaped internally.
- **Deterministic.** The result depends only on which events are present. It is checked with the same property tests as the ledger fold: order-independent, idempotent, any merge path.

This is what makes partial updates safe:
- On one machine, writes go through the ledger's lock. Two sessions that patch different leaves both land, and neither has to read first.
- Across branches, the files merge as a union, and only real same-leaf clashes are flagged.
- `if_rev` is needed only when the agent rewrites something it read, such as an array.

### 6.5 Journal numbers

- `n` is 1 plus the highest `n` in the live view, which spans every worktree and local branch on the machine.
- The write is conditional on the journal stream's `rev`. If another session appended meanwhile, tkt re-numbers and retries by itself, so the agent never sees that conflict.
- `n` is stored in the event, so it never changes, even after merges. That makes `--after 42` a reliable cursor.
- Two clones on different machines can both append `#18` before they sync. Both are kept, ordered by time, and `journal auth 18` returns both (§12).

### 6.6 What changes in the ledger

- **Drafts may carry extra frontmatter keys** (for `n`). Events already read and keep unknown keys; the change is to let a draft write them.
- Nothing else. Atomic writes across streams already exist (`batch`): one `record` is one batch over `s.<name>` and `j.<name>`, all or nothing. The lock, the live view, the branch scope, the change feed and `sync --rebuild` all come with the second ledger instance.

## 7. Writing: `tkt record`

One command for everything, so that capturing context is one call at the end of a step:

```
tkt record NAME [JSON]            JSON as the argument, or with --stdin (quoted heredoc)
tkt record NAME --add-ticket ID   shorthands for the ticket set; repeatable; also --remove-ticket
```

| Request key | Meaning |
|---|---|
| `state` | A merge patch for the state. The first write of a state must include `title`. |
| `entry` | One journal entry; it must have `title`. |
| `tickets` | `{"add": [...], "remove": [...]}`. Unknown ticket ids are refused. |
| `if_rev` | Optional: the state's `rev` that the patch was computed from. It works like `--if-rev`: exit 3 lists what changed meanwhile. |

At least one of `state`, `entry` or `tickets` must be given.

The result, as JSON, or as one line of text:

```json
{ "name": "auth", "rev": 9, "n": 17, "state_bytes": 3120,
  "tickets": { "total": 9, "done": 7 }, "conflicts": [], "warnings": [] }
```

**Limits:**
- tkt warns when the state is larger than 8 KB (about 2,000 tokens) or an entry is larger than 4 KB: "this is meant to be a summary".
- It refuses a state over 64 KB, or an entry over 32 KB.
- Warnings come back in the result, so the agent sees them.

**`tkt new … --ws NAME`** (§15, Q3) files a ticket and adds it to the workstream's set. It is the common case while working on a story, and it saves a call.

## 8. Reading

### 8.1 Workstreams

| Command | Gives |
|---|---|
| `tkt ws` | One line per workstream: name, status, tickets done of total, number of journal entries, last change, title. Done and dropped workstreams are hidden unless `--all` is given. |
| `tkt ws NAME` | The state as compact text (§5), plus ticket progress, the last update, and the last 3 journal headlines. `--json` gives `{name, rev, state, conflicts, tickets: [{id, status, …}], updated_at, updated_by, journal: {count, last}}`. |
| `tkt ws NAME --section phases.p3` | One part of the state only. |
| `tkt ws NAME --log [--since TIME]` | The history of the state: each patch with its time and actor. A returning session reads only what changed since it last looked. |
| `--branch` | As everywhere: only this checkout, not the live view. |

### 8.2 Journals

| Command | Gives |
|---|---|
| `tkt journal NAME` | Headlines, oldest first (like `tkt log`): `#n`, time, actor, kind and title. By default it lists the last 20. |
| `tkt journal NAME 14` / `14..17` | Those entries in full. |
| `--last K`, `--after N` | The last K entries; the entries after number N (a cursor). |
| `--since DATE`, `--until DATE` | By date (local time, as in reports). |
| `--kind K`, `--grep "words"` | By kind; by every word, case-insensitive, over the entry's text (like the Go to box). |
| `--full` | Full entries instead of headlines, for any of the filters above. |
| `--count` | Only the number of entries that match. |
| `--kinds` | Each kind used so far, with its count, the keys its entries use, and the newest `n`. A session uses it to keep consistent shapes. |
| `tkt journal --grep "words"` | Without a name: searches every journal. |

All of them take `--json`. Headlines are the default because they are what an agent needs in order to pick entries to read.

### 8.3 SQL and reports

The query snapshot gets three tables. `tkt query` and report templates can use them:

```sql
CREATE TABLE workstreams (name TEXT PRIMARY KEY, title TEXT, status TEXT, summary TEXT,
                          state TEXT,          -- the JSON document
                          rev INTEGER, conflicts TEXT, created_at TEXT, created_by TEXT,
                          updated_at TEXT, updated_by TEXT);
CREATE TABLE workstream_tickets (name TEXT, ticket_id TEXT, PRIMARY KEY (name, ticket_id));
CREATE TABLE journal (name TEXT, n INTEGER, at TEXT, actor TEXT, kind TEXT, title TEXT,
                      entry TEXT);             -- the JSON entry
```

```bash
tkt query "SELECT n, title FROM journal WHERE name = 'auth' AND json_extract(entry, '$.failed') > 0"
```

A built-in report, **`workstreams`**, is a digest for people. For each active workstream it shows:
- the title, status and summary;
- ticket progress, and the open tickets by severity;
- the last 3 journal headlines.

It is the same report in the CLI and on the web Reports page.

## 9. MCP

The CLI stays the primary interface. It costs no context, the skill already teaches it, and it is how agents use tickets. MCP is for clients that prefer tool calls, or have no shell. It has exactly two tools, and their arguments are the CLI's request and options as JSON, so the skill teaches one shape for both.

| Tool | Arguments | Description (as the client sees it) |
|---|---|---|
| `record` | `name`, `state?`, `entry?`, `tickets?`, `if_rev?` | "Write to a workstream in one step: a journal entry, a state patch (JSON merge patch: send only what changed, `null` deletes) and ticket set changes, all or nothing." |
| `read` | `name?`, `section?`, `log_since?`, `all?`, `journal?: {n, from, to, last, after, since, until, kind, grep, full, count, kinds}` | "Read workstreams. With no name, a list. With a name, its state, ticket progress and newest journal headlines. `journal` queries entries; you get headlines unless `full` is set." |

Two short definitions cost a few hundred tokens of context per session. Tickets are not exposed over MCP: agents already use the CLI for them, and a second way would double what the skill has to teach.

**Transports:**
- **`tkt mcp`** speaks MCP over stdio. The client starts it:

  ```json
  { "mcpServers": { "tkt": { "command": "./bin/tkt", "args": ["mcp"] } } }
  ```

  The actor is the session's `TKT_ACTOR`, as for the CLI. There is no port to find, and no server has to be running.
- **`tkt serve` answers MCP at `api/mcp`** (Streamable HTTP), for hosts that already proxy `tkt serve`, such as minirex.
  - The actor comes from the `--actor-header` header when that flag is set, else the server's actor.
  - The same host and origin checks as web writes apply.
  - The port changes on every start, so the host has to tell the client the URL. This is why stdio is the default for plain Claude Code.
- **Opt-in.** `tkt init` and `tkt migrate` do not add `.mcp.json`. The user guide shows the snippet. Tool definitions are loaded in every session, while the CLI costs nothing until it is used.

## 10. Web interface

- **Top bar:** a **Workstreams** link next to Reports. The Go to box also finds workstreams by name and title.
- **`#/ws`:** one card per active workstream, showing:
  - title, status and summary;
  - a ticket progress bar (done, open, in progress), with open Critical and Major tickets counted;
  - the number of journal entries and the newest headline;
  - when it last changed, and who changed it.

  Done workstreams are listed under a fold.
- **`#/ws/<name>`:**
  - **Renderings** (built after this section was first written): **Dashboard** (the default), **Tables**, **Outline** and **Generic**, switched on the page. The first three guess each part's meaning from its form and key names (status words coloured, test results as ✓/✗ badges, sets of like objects one row or line per item, sections placed by role) and follow the shape's `display` hints (§4.6) where it has them. Generic is the first rendering, described here:
  - **State, rendered generically, whatever its shape:**
    - objects become headed sections and key/value lists;
    - an array of similar objects becomes a table;
    - other arrays become bullet lists;
    - strings are shown as text (tkt renders no Markdown), with links clickable;
    - every ticket id becomes a chip with its live status and a link;
    - an object that lists tickets gets an "n of m done" bar;
    - conflicted leaves are marked, with their alternatives.
  - **Changed since your last visit:** the page remembers when the workstream had last changed when you saw it (in localStorage, like other settings). Sections that have changed since then are highlighted, and each says who changed it and when. **History** shows the patches.
  - **Tickets:** the set, with status, priority and severity, done ones last.
  - **Journal:** newest first, as headlines that expand into the full entry, which is rendered like the state. It can be filtered by kind, by words and by dates. `#/ws/<name>/<n>` opens entry n.
- **Ticket page:** an "In workstreams: auth" line, next to the Pinned line, and the journal entries that list this ticket.
- **Live:** the server watches the workstream ledger's feed and sends `event: ws`. The pages reload what they show.
- **API:** `GET api/ws`, `GET api/ws/<name>` (`?log=1` for the history), `GET api/ws/<name>/journal?…` with the same options as the CLI, and `GET api/journal?…` over every journal (the ticket page's mentions). Plus `api/mcp` (§9).
- **Read-only** in the first version. People steer through the agent; human notes are §15, Q4.

## 11. The skill

The skill describes the tool and how to write workstreams well. It does not decide when a project uses them. That remains the user's call, or the project's CLAUDE.md's, as with every other tkt workflow. Draft text for `.claude/skills/tkt/SKILL.md`:

> ## Workstreams: the working context of a larger story
>
> A workstream is a named, committed summary of a larger piece of work: a feature, a plan, a migration. It has a **state** (where the story stands now), a **ticket set** (the story's tickets, with live progress) and a **journal** (numbered entries: what happened, step by step). It is how the user, and the next session, learn where things stand without asking you or reading long documents.
>
> **When.** Start a workstream when the user asks you to track a story, or when the project's CLAUDE.md says to. If you are told which workstream you are working on, keep it current. Record at the end of each meaningful step, and whenever you learn something that the next session would otherwise lose.
>
> **Read cheaply.** `tkt ws NAME` gives the state, ticket progress and the latest headlines. `tkt journal NAME --last 10` gives headlines only. Fetch full entries by number (`tkt journal NAME 14`) only when you need them. `tkt ws NAME --log --since <time>` shows only what changed since you last looked.
>
> **Write in one call.** `tkt record NAME --stdin` with `{"entry": {...}, "state": {...}, "tickets": {"add": [...]}}`. Any part can be left out, and it is all or nothing.
>
> **You choose the shape.** tkt stores any JSON and imposes no schema. Use the structure that best tells this story at this stage, and change it as the work changes. While designing, record options, decisions and open questions. While testing, record suites, results and coverage. Delete sections that stopped helping (`null`). Only a few keys are reserved:
> - in the state: `title` (one line, required), `status` (one word), `summary` (1–3 sentences);
> - in entries: `title` (one line, required), `kind` (your label for the shape), `tickets` (ids).
>
> **Rules that keep it readable and cheap:**
> - The state is a summary for a person with two minutes. Link to details instead of copying them: a repository path, a journal entry number, a ticket id. tkt shows every ticket id with its live status, so never copy ticket text.
> - The state patch is a JSON merge patch. Send only what changed: objects merge, arrays and values replace, `null` deletes.
> - For collections you update one item at a time (phases, test suites, decisions), use objects keyed by short stable names, not arrays. Two sessions editing one array conflict, but different keys merge.
> - When you rewrite something you read, such as an array, pass `"if_rev": <rev you read>`.
> - Journal entries are permanent. To correct one, add a new entry that says so (`"corrects": 12`). Use the same shape for the same `kind`; `tkt journal NAME --kinds` shows what this journal already uses.
> - Stay under about 8 KB of state and 4 KB per entry (tkt warns beyond that). Never record secrets: all of this is committed to git.
>
> **Shapes.** A repository may standardise workstreams with shapes (`tkt ws --shapes`). If a workstream names one (`"shape": "feature"`), or the repository has a `default` shape, read it once (`tkt ws --shape NAME`) and follow it for the keys it names. Beyond them you are as free as before. With `check: enforce`, a write that breaks the shape is refused with every problem listed: fix them and retry.

`reference.md` gets the command table, the JSON shapes of `record` and `read`, the SQL tables, and the MCP snippet.

## 12. Limits

| Limit | Consequence | What to do |
|---|---|---|
| tkt does not understand the shape. | It cannot check that phases agree with the tickets, or that a section is up to date. A shape (§4.6) checks structure, not truth. | The agent and the reader are the check. Ticket ids, at least, always show live status. |
| Shapes are checked on write only. | A merge, or a shape changed later, can leave a state that breaks its shape. | Reads list the problems; the next write fixes them. |
| An array is one value. | Two sessions changing the same array conflict. | Use objects keyed by name for collections that change item by item. Resolve a conflict with one more write. |
| Journal numbers can repeat across machines. | Two clones that append before syncing both write the same `#n`. | Both entries are kept and shown in time order. `journal NAME n` returns both. On one machine numbers never repeat. |
| Entries cannot be edited or deleted. | A wrong entry stays in the record. | Add a correcting entry. A git revert removes an entry's file, like any event. |
| One repository. | A story that spans repositories, like your context hub's workstreams, is not covered. | Keep the workstream in the repository where most of the work happens, and reference the others. |
| Not in `tkt changes`. | The change feed covers tickets only. | `tkt ws NAME --log --since`, and the web page's live updates. |
| Read-only web page. | People cannot add notes in the browser. | Ask the agent. See §15, Q4. |
| Size limits | 64 KB of state, 32 KB per entry. | Put detail in repository documents and link to them. |
| Committed like code | Anything recorded is in git history for good. | Never record secrets. The skill says so. |

## 13. Alternatives considered

- **Markdown files, the current journals.**
  - Expensive to read (§1).
  - Two branches appending to one file produce a textual merge conflict.
  - They cannot be queried.
- **A fixed schema** (typed phases, ADRs, test plans).
  - It fits one kind of story at one stage.
  - Every new need would be a tkt release.
  - It ignores what current models are good at.
- **A ticket type "story" or "epic"**, holding its summary in the description.
  - A description is one register, so every update rewrites all of it, and any two concurrent updates conflict.
  - Ticket fields are flat strings.
  - There is no journal, and stories would mix into ticket lists.
- **Replacing the whole state on every update.**
  - Costs about 30 times the tokens of a patch.
  - Every pair of concurrent updates conflicts.
- **JSON Patch (RFC 6902)**, a list of operations with array indexes.
  - Models get indexes wrong.
  - A merge patch is what an agent would write anyway.
- **Many specific tools** (create, update, append, get, search, size…). Each tool is context in every session, and one more choice for the agent. Two tools with JSON options cover everything.
- **Local storage only, like pins.** It breaks W1: the context would not travel with the code. That is fine for pins, which are personal, but wrong for the story.

## 14. Build order

1. **Ledger:** drafts can carry extra frontmatter keys (§6.6). Add tests.
2. **Workstream layer** (`src/ws.ts`):
   - names;
   - the patch fold (§6.4), with property tests over random multi-branch histories;
   - journal numbering with retry;
   - `record` as one batch;
   - size checks;
   - shapes: the JSON Schema subset, built-in starter shapes, `.tickets/shapes/`.
3. **CLI** (`ws`, `journal`, `record`, `new --ws`), with `--json` everywhere. Add binary tests:
   - 7 concurrent records to one workstream;
   - leaf conflicts across two worktrees, and their resolution;
   - numbering across worktrees;
   - `--branch`;
   - `sync --rebuild`.
4. **Query snapshot** tables, the `tkt schema` notes, and the `workstreams` report.
5. **Skill and docs:** SKILL.md and reference.md (§11), a user guide section, limitations (§12), spec, CLAUDE.md quick reference. `tkt migrate` delivers the skill to other projects.
6. **Web:** the API, the Workstreams page, the workstream page, the ticket-page links and `event: ws`. Check them in Chrome on a scratch repository.
7. **MCP:** `tkt mcp` over stdio, then `api/mcp` on `tkt serve`. Test with Claude Code using the `.mcp.json` snippet.

Steps 1 to 5 are useful on their own: agents can keep workstreams before the web page exists.

## 15. Questions, settled 2026-12-28

| # | Question | Decision |
|---|---|---|
| Q1 | The name: *workstream* or *livestream*? | **Decided: workstream**, CLI `tkt ws` (§3). |
| Q2 | Should `tkt init` and `tkt migrate` turn MCP on (write `.mcp.json`), or should it be opt-in? | **Decided: opt-in.** The CLI reaches every session for free, while tool definitions cost context in all of them. |
| Q3 | Should `tkt new` get `--ws NAME`, to file a ticket and add it to a workstream in one call? | **Decided: yes.** It is the common case while working on a story. These are two ledgers, so it is two writes. If the second fails, the error says so, and `tkt record NAME --add-ticket ID` repeats it. |
| Q4 | Should the first web version be read-only, or let people add notes (a journal entry of kind `note`) or edit the summary? | **Decided: read-only first.** Add notes once you have used it, if steering through the agent turns out to be too slow. |
| Q5 | Should existing Markdown journals (the studio journal) be importable, keeping their dates? | **Decided: later, if wanted:** `tkt journal NAME --import` from a JSON array. Each entry keeps its original time through the ledger's import path, the one `tkt migrate` uses. The agent does the Markdown-to-JSON conversion. |
