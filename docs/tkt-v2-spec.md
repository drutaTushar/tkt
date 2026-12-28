# tkt v2: tickets on the ledger, factory additions, web interface

**Status (2026-12-08):** roadmap step 4, specified and approved; the decisions in §11 are settled. Step 5 (implementation) is in progress on branch `v2`. It builds on the ledger (`docs/ledger-design.md`). The rules a software factory must follow, and the guarantees tkt gives it in return, are in `docs/factory-contract.md`. That contract is the interface between the two and is normative.

**Principles carried over:**
- Minimalism.
- One binary, no service.
- Stale reads are allowed; stale writes are rejected.
- The committed event files are the truth; everything else is a cache.

---

## 1. Summary of decisions

| Area | Decision |
|---|---|
| Ticket | One ledger stream. Fields from `config.yml` are registers, labels are a set, the description is a body register, and each comment is an event. |
| Reads | Live view by default; `--branch` narrows to this checkout. Every read command has a `--json` form, and only that form is part of the contract. |
| Claims | New `tkt claim` and `tkt release` commands: conditional writes driven by a `workflow` section in `config.yml`. tkt never expires a claim; leases belong to the factory. |
| Signals | `tkt changes --wait <s>` for scripts; server-sent events in `tkt serve` for the browser. |
| Audit | New `tkt log <id>`: every event with actor, time and branch. |
| Exit codes | 0 ok, 1 error, 3 conflict, 4 feed reset, **5 busy** (new: the write lock was not acquired in 15 s, and nothing was written). |
| Agent reads without tkt | Rendered view at `.tickets/.view/<id>.md`, one copy per worktree, gitignored. |
| Web | `tkt serve`: 127.0.0.1 only, no auth, a JSON API plus server-sent events, a board/list/ticket UI embedded in the binary, URLs that work under any proxy prefix. |
| Migration | `tkt migrate`: v1 files become events. It is idempotent, so it can absorb late v1 edits from old branches. |

---

## 2. Ticket model

**A ticket is a ledger stream:**
- Ticket id = stream id.
- New ids are `YYYYMMDD-<8 hex>` (32 random bits, decided).
- Migrated v1 ids (`YYYYMMDD-<4 hex>`) are kept.

| Ticket part | Ledger representation |
|---|---|
| Scalar fields: `title`, `type`, `status`, `severity`, `priority`, `component`, `assignee`, `environment`, `affected_version`, `reproducible`, `repro_rate`, `date_observed`, `screenshot`, `logfile`, unknown keys | `set` registers |
| `labels` | Set (`add`/`remove`). `--labels a,b` is turned into the add/remove difference against the current labels; `--add-label`/`--remove-label` record only the named elements. |
| `depends_on` *(new, decided §11)* | Set of ticket ids |
| `description` | `body_is: description` (a register holding the event body) |
| Comment | An event with `op: comment` and a body. It never conflicts. |
| `reporter` | Actor of the `create` event. Migration sets it explicitly. |
| `created_at`, `updated_at` | Timestamps of the first and last event. |
| `rev` | Ledger rev: the feed position of the ticket's last live change. It is opaque. |

**Operations** (the `op` label on events):
- `create`, `update`, `comment`, `claim`, `release`, `migrate`.
- The fold treats every op the same way, so a new op name never breaks an older tkt.

**Validation:**
- Values are checked against the writer's `config.yml` at write time, as in v1.
- Reads never reject a value. An event from a branch with a newer config may carry an unknown status; it is shown as-is and reported by `tkt config validate`.

**Workflow config** (new, optional; the defaults suit the current config):

```yaml
workflow:
  claimable: [open]          # statuses a ticket can be claimed from
  claimed: in-progress       # status a claim sets
  released: open             # status a release sets
  done: [closed, wontfix]    # finished: used by --ready and reports
  require_actor: false       # true: writes fail unless TKT_ACTOR is set (recommended for factories)
```

---

## 3. CLI

The v1 commands keep their names and flags. Changes are in **bold**.

| Command | v2 behaviour |
|---|---|
| `init` | As v1. Also adds `.view/` to `.tickets/.gitignore`, installs the view-refresh git hooks (§5), and installs the Claude Code skill in `.claude/skills/tkt/` unless a changed copy is there. |
| `new [type] …` | As v1. Prints the id; with `--json`, a write result. |
| `list [filters]` | As v1, plus **`--ready`**, **`--conflicted`**, **`--unmerged`**, **`--branch`**. `--assignee ""` means unassigned. |
| `show <id>` | Fields, then conflicts with their alternatives, then the branches holding unmerged changes ("status: review, on agent1, not merged"), description and timeline. **`--branch`**. |
| `update <id> …` | As v1. `--if-rev`, `--if field=value`. `--description` still requires `--if-rev`. |
| `comment <id> <text>` | As v1. **`--stdin`** for long bodies. |
| **`claim <id>`** | Assign to `$TKT_ACTOR` and set `workflow.claimed`, if the ticket is unassigned (or already assigned to you) and its status is claimable. **`--from <actor>`** takes over from another actor. **`--if-rev`**. |
| **`release <id>`** | Clear the assignee and set `workflow.released`, if assigned to you (or `--from <actor>`). |
| **`log <id>`** | Every event, oldest first: time, actor, op, changes, and the branches where it is. |
| `changes` | As v1, plus **`--wait <seconds>`**: blocks until something changes or the time passes. |
| `query <sql>`, `report` | As v1, over a read-only snapshot of the chosen view (§7). |
| `config …`, `schema` | As v1. `schema` documents the JSON shapes as well. |
| `sync` | Refresh the index and re-render the view. **`--rebuild`** drops the live store and rebuilds it (new feed epoch). |
| **`serve`** | Web interface (§6). |
| **`ws`, `journal`, `record`, `mcp`** | Workstreams and journals: a story's state, ticket set and journal, in a second ledger at `.tickets/ws/`. Design and behaviour: `docs/workstreams-design.md`. `new … --ws NAME` adds the new ticket to a workstream. |
| **`migrate`** | v1 → v2 (§8). Also replaces the skill with this version's, removes the v1 `/tkt` and `/bug` commands, and installs the hooks. |
| **`version`** | `--json`: `{"tkt": "2.x.y", "contract": 1, "store": <schema>}`. |

**Rules for every command:**
- `--json` output is part of the contract. The JSON shapes are in `docs/factory-contract.md` §5, and human-readable text may change at any time.
- With `--json`, errors are written to stderr as JSON: `{"error", "code", "changes"?}`.
- Unknown flags are errors, as in v1.

---

## 4. Factory additions

Each addition exists because a factory cannot do the job safely without it, and none of them schedules work.

| # | Addition | Why |
|---|---|---|
| F1 | `--json` everywhere, with versioned shapes | Factories parse output. Text output must stay free to change. |
| F2 | `claim` / `release` / `--from` | A named claim primitive. It removes a whole class of bugs: a forgotten condition, a misspelt status, or a claim that is not idempotent after a timeout. |
| F3 | `changes --wait` | Event-driven factories without a polling loop. |
| F4 | `log <id>` | The "all past actions" part of the aim, readable by agents. |
| F5 | Exit code 5 (busy) | "Retry later; nothing happened" must be distinguishable from real errors. |
| F6 | `workflow.require_actor` | Without `TKT_ACTOR`, every agent records as `$USER`, and claims cannot tell agents apart. |
| F7 | `--branch`, `--unmerged`, and per-field "here" in JSON | The live view predicts merges. A factory deciding "done" needs to know what is actually merged. |
| F8 | `list --conflicted` | Concurrent edits from two machines (for example a double claim) surface after a merge. The factory needs to find them. |
| F9 | `depends_on` + `list --ready` *(decided, §11)* | Planner agents split work into dependent tickets, and worker agents need "what can I start now". Without it, dependencies would live outside the record. |

**Not added**, by design:
- Leases, TTLs and heartbeats.
- An agent registry.
- Priority queues beyond `--ready` ordering.
- Webhooks.
- Locks across machines.
- Driving Claude.
- Multi-ticket atomic commands on the command line. The ledger supports batches; a `tkt batch` can be added when a factory needs one.

---

## 5. Rendered view

- **What and where:**
  - `.tickets/.view/<id>.md` in every worktree; `.view/` is gitignored.
  - It is a read-only cache of the live view for agents that read files instead of calling tkt.
- **Format:**
  - Frontmatter with `id`, `rev`, `heads` and `rendered_at`.
  - A one-line warning: `Read-only cache …; act with: tkt update <id> --if-rev <rev>`.
  - A field table, then conflicts, the changes not merged into *that* checkout (with their branches), the description, and comments.
- **When it is written:**
  - Whenever a tkt process changes the live index (a write, or a scan that found changes), it re-renders the changed tickets into every worktree, each with its own "not merged here" section. A ticket that left the live view has its file removed.
  - Rendering runs after the change is committed, outside the write lock. To keep a slow process from leaving an older state on disk, the renderer compares revs afterwards and renders again whatever moved on meanwhile. Measured: 0.6 ms per write with 12 worktrees.
  - `tkt sync` re-renders every ticket into *this* worktree and removes stale files. It rewrites only files whose content changed (about 100 ms at 1,000 tickets).
  - Rendering problems (for example an unwritable directory) are warnings; they never fail a command.
- **Git hooks:**
  - `tkt init` installs `post-checkout`, `post-merge` and `post-rewrite` hooks that run `tkt sync --quiet`. They cover new worktrees, checkouts, merges, pulls and rebases, where "not merged here" changes without the live index changing.
  - `init` is idempotent: in an existing project it adds missing `.gitignore` lines, installs or updates the hooks, and renders the view.
  - Hooks that are not tkt's are never edited, and neither are directories set with `core.hooksPath` (husky and similar). `init` prints the line to add instead.
  - A hook never fails the git command.
- **Freshness:**
  - It is as fresh as the last tkt run or git hook on this machine. Nothing refreshes it on a timer.
  - Git operations without hooks leave it stale until the next tkt command or `tkt sync`: `git reset`, `git stash`, and committing a merge after resolving conflicts.
  - Acting on it is safe only with `--if-rev <rev from the file>`.

---

## 6. Web interface

### 6.1 `tkt serve`

```
tkt serve [--port N] [--allow-host HOST]... [--actor-header NAME] [--theme auto|light|dark]
```

- **Process:**
  - It listens on **127.0.0.1 only**. There is no flag to change this; remote access goes through an authenticating proxy (minirex).
  - Port 0 (the default) picks a free port.
  - When ready, it prints one JSON line on stdout: `{"url": "http://127.0.0.1:PORT/", "pid": N}`.
  - SIGTERM shuts it down cleanly.
- **Scope:**
  - One server per project checkout or session, with no multi-repo mode.
  - It serves the live view of its repository. The "branch" scope is the worktree it was started in.
- **Web writes:**
  - They land as event files in the server's own worktree, like any other tkt write.
  - They are not committed: someone commits them, as with any agent's or human's edits. Start `tkt serve` in the checkout whose branch should carry web edits, usually the main checkout.
  - The UI shows how many ticket changes in that worktree are uncommitted.
- **Actor:**
  - It is the value of the `--actor-header` header when that flag is given and the header is present; otherwise the server's own `TKT_ACTOR` or `$USER`.
  - The proxy must strip any client-supplied copy of that header. This is the proxy's job, and it is in the integration notes.
- **Theme:**
  - `--theme`, else the `TKT_THEME` environment variable, else `auto`: follow the browser's `prefers-color-scheme`. `light` or `dark` is set as `data-theme` on the page's `<html>`, so the first paint is right.
  - The dark palette is minirex's (GitHub dark). Hosts set `TKT_THEME`, not the flag: older binaries ignore the variable but reject unknown flags. An unknown `TKT_THEME` value only warns and uses `auto`; an unknown `--theme` is an error.

### 6.2 Security (no auth does not mean no defences)

| Threat | Defence |
|---|---|
| Another machine connects | Bound to 127.0.0.1 only. |
| DNS rebinding (a hostile page resolves its own name to 127.0.0.1) | The `Host` header must be `127.0.0.1:<port>`, `localhost:<port>`, or listed with `--allow-host` (for example the proxy's public name; an entry without a port matches any port). Anything else gets 403. |
| Cross-site writes from a hostile page in the user's browser | Writes require `Content-Type: application/json` (otherwise 415), which forces a CORS preflight that tkt never answers. An `Origin` header, when present, must match an allowed host (otherwise 403). No CORS headers are ever sent. |
| Script injection through ticket text | The UI inserts ticket text only as text; React escapes it. Markdown is not rendered in v2.0 (plain text with wrapped lines, `http(s)` links made clickable, opened with `rel="noopener noreferrer"`). |
| Injected or third-party scripts, framing | The page is served with a strict CSP: `default-src 'none'`, scripts from `'self'` plus the sha256 of the one inline script (the trailing-slash redirect), styles and connections from `'self'` only, `frame-ancestors 'none'`, `form-action 'none'`, `base-uri 'none'`; also `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`. |
| Path traversal | Only embedded assets are served, matched by file name, never files from disk. |
| Large bodies | 1 MiB request limit (413). |

### 6.3 Pages

All routing is in the URL hash (`#/…`), so the server never needs to know the proxy's path prefix. If the page is opened without its trailing slash (`/proxy/9`), a small inline script adds it, so relative URLs resolve under the prefix.

- **Tab title:** `tkt - <project.name>`, set by the server in the page it serves, so several open boards can be told apart.
- **Top bar:**
  - Project name and a scope toggle: **Live** | **Branch: `<branch>`**.
  - **Go to ticket**, on every page: workstreams whose name or title contains every word typed, then such tickets, drop down under it (tickets not done first, then the most recently changed); arrow keys and Enter, or a click, open one. `/` focuses it.
  - Who you are (actor), the connection state (live / reconnecting), the number of uncommitted ticket changes in the server's worktree, and **New ticket**.
  - **📌 N pinned**, when pinned tickets are not done yet: N counts them, and a click opens the list filtered to them (Pinned: any list, Status: not done).
  - The scope, filters, sort order and collapsed columns are remembered in the browser (`localStorage`).
- **Board `#/`:**
  - One column per configured status, in config order. Done columns can be collapsed.
  - Each card shows id, title, priority, severity, assignee and labels.
  - Badges: ⚠ *conflicted*, ⎇ *unmerged* with branch names (the card's state comes from a branch not merged into this checkout), and 📌 with the pin list (the note, who and when on hover).
  - Filter bar: text (every word in the id or title), status (or "not done": any status outside `workflow.done`), priority, severity, assignee (or unassigned), component, label, type, "conflicted only" / "not merged here only", and, when anything is pinned, Pinned (any list, or one list). On the board, a status filter also hides the columns it excludes.
  - Cards are ordered by priority, then severity, then age. Statuses found on tickets but missing from the config get their own column.
  - Dragging a card to another column changes its status, conditional on the rev the card showed. On a conflict, the card snaps back and a notice says who changed what.
- **List `#/list`:** a sortable table with the same filters, columns from the config.
- **Reports `#/reports/<name>`** (default `activity`; §7):
  - A report menu (`tkt report --list`) and a control per declared parameter: a select for choices, and for parameters named after a field (`component`, `severity`, `priority`, `type`, `status`, `environment`, `label`, `assignee`), the configured values; a number or text box otherwise. Values are remembered per report; **Defaults** forgets them. A parameter without a default must be chosen before the report runs.
  - The report's Markdown layout drawn as headings, paragraphs and real tables. Ticket ids, and the title in the same row, link to the ticket. A column of numbers gets bars scaled to its largest value; zeros are muted.
  - It reloads on change events, honours the Live/Branch switch, and **Copy Markdown** copies the same text `tkt report` prints. A line under it gives the equivalent `tkt report … --json` command.
- **Workstreams `#/ws`:** a card per workstream (name, status, title, summary, tickets' progress bar, the latest journal headline, entries, last change); done and dropped ones folded below.
- **Workstream `#/ws/<name>`** (`#/ws/<name>/<n>` opens entry n):
  - Title, status, summary, rev and shape; conflicts, shape problems and size warnings as notices.
  - The ticket set as a table with live status, and a progress bar.
  - Each top-level key of the state as a section, in one of four renderings switched at the top right and remembered in `localStorage`:
    - **Dashboard** (the default): tiles for the status, the phases (one coloured segment each), tickets done, tests passing or failing, blockers and the next step; then a main column (phases, decisions, everything else) and a side column (next, tests, blockers, questions, docs).
    - **Tables**: each set of like objects as a table, one row per item, coloured by its status.
    - **Outline**: one line per item (status, headline, short fields) with longer fields beneath; items with a status as a progress line.
    - **Generic**: objects as labelled rows, arrays of flat objects as tables, short lists inline, no guessing.
  - The first three guess what each part is (`web/ws-render.ts`): status words as coloured pills, test results ("176 pass, 0 fail", `{passed, failed}`) as ✓/✗ badges, coverage as a meter, paths, hashes and links in monospace. A shape's `display` block overrides the guesses: a view, headline key, status key and column per section, extra status words, a colour per journal kind.
  - Every ticket id in any string is a chip with the ticket's live status; a section listing several tickets shows "n of m done". Conflicted leaves are marked.
  - Sections changed since your last visit (kept per workstream in `localStorage`) are highlighted.
  - The state's history (`?log=1`), loaded when opened.
  - The journal, newest first: headlines that open into the whole entry, filtered by words, kind and dates.
  - Read-only: no buttons write anything.
- **Ticket `#/t/<id>`:**
  - The ticket's pins, with their notes, under the breadcrumb, and the workstreams it belongs to and the journal entries that mention it.
  - Editable title.
  - A grid of field selects (enums from the config; assignee from `team`).
  - Label chips (add/remove become set operations).
  - Depends-on chips (links to the other tickets; add by id, remove with ×).
  - The description, edited with Edit → Save conditional on rev, as the CLI requires. If someone else changes the description while you edit, their version is shown under yours, with "Discard mine, keep theirs" and "I have merged it into mine".
  - **Conflicts panel:** each conflicted field shows every value with who wrote it and on which branch. "Use this value" writes it conditional on rev, which resolves the conflict.
  - **Timeline**, oldest first: creation, field changes ("status open → review"), and comments. Each entry has actor, time, and a branch badge when it is not in this checkout.
  - Comment box.
- **New `#/new`:** a form generated from the config, with its defaults. Title and type are required.
- **Live updates:**
  - On a change event, the board or list refetches (debounced 200 ms), and an open ticket page refetches its ticket.
  - If you are editing the title or description when the ticket changes, it is not reloaded under you: a notice ("This ticket was just changed by agent3") offers "Discard my edit and reload". Saving anyway is still conditional on the rev you loaded, so it fails with what changed rather than overwriting.
  - After any failed write the page shows the reason (who changed what, or "busy") and reloads the latest state.

There are no claim or release buttons. The web scope is view, new, update and comment (decided); claims are a factory primitive. Pins and workstreams are shown but not changed: the agent the user asks changes them, or `tkt pin` and `tkt record`.

### 6.4 HTTP API

All paths are relative (`api/…`), so the UI works under any proxy prefix. The server routes on the last `/api/meta|events|tickets|reports|pins|ws|journal|mcp…` in the path, so even a prefix that contains `/api/` works.

| Method | Path | Input | Output |
|---|---|---|---|
| GET | `api/meta` | | `{project, version, contract, actor, worktree, branch, uncommitted, config}` (config = enums, team, defaults, workflow) |
| GET | `api/tickets` | `?scope=live\|branch&status=&assignee=&component=&type=&priority=&severity=&label=&q=&ready=1&conflicted=1&unmerged=1` | `{cursor, tickets: [list item]}` |
| GET | `api/tickets/:id` | `?scope=` | Ticket (contract §5) plus `timeline` (the `tkt log` entries) |
| POST | `api/tickets` | `{fields, sets, description}` | 201, write result |
| PATCH | `api/tickets/:id` | `{set, sets, add, remove, description?, if?}`, header `If-Match: "<rev>"` | Write result, or 409 |
| POST | `api/tickets/:id/comments` | `{body}` | 201, write result |
| GET | `api/events` | `Last-Event-ID` or `?since=<cursor>` | Server-sent events |
| GET | `api/reports` | | `[{template, source, title, params}]`, as `tkt report --list --json` |
| GET | `api/pins` | `?scope=` | The pin lists, as `tkt pins --json` |
| GET | `api/ws` | `?scope=&all=1` | The workstreams, as `tkt ws --json` |
| GET | `api/ws/:name` | `?scope=`; `?log=1&since=` | The workstream, as `tkt ws NAME --json`; with `log`, its state's changes. 404 for an unknown one |
| GET | `api/ws/:name/journal` | `?scope=&n=&from=&to=&last=&after=&since=&until=&kind=&grep=&full=1&count=1&kinds=1` | As `tkt journal NAME … --json` |
| GET | `api/journal` | the same | Every journal's entries, as `tkt journal … --json` |
| POST | `api/mcp` | One JSON-RPC message or a batch | MCP over HTTP (tools `record` and `read`): JSON responses, 202 for notifications only, 405 for GET. Writes are recorded as the `--actor-header` user, else the server's actor |
| GET | `api/reports/:name` | `?scope=` and the report's parameters (`?by=week&last=8`) | The report, as `tkt report --template <name> --json`; 400 for a bad or missing parameter, 404 for an unknown report |

- **Status codes:**
  - 400: invalid field or value.
  - 404: not found.
  - 409: conflict, with body `{error, changes}`.
  - 413: request too large.
  - 415: a write without `Content-Type: application/json`.
  - 403: host or origin not allowed.
  - 503 with `Retry-After`: busy (exit code 5).
- **Rules:**
  - A description change without `If-Match` is refused (400), as on the command line.
  - The UI sends `If-Match` on every edit.
- **Event stream:**
  - Each message has `id: <cursor>` and data `{ticket, kind, actor, op, event}`.
  - When the epoch changes, `event: reset` tells the client to refetch everything.
  - `event: pins` (no id) says the pins changed; the client refetches `api/pins`. Pins are not ledger events, so they are not in the feed.
  - `event: ws` (no id) says a workstream or journal changed (the workstream ledger's cursor moved); the client refetches what it shows.
  - The browser's automatic reconnect sends `Last-Event-ID`, so no change is missed.
  - A comment line is sent every 5 s. Verified: Bun closes idle connections after 10 s, and proxies drop silent ones.
  - The server polls the feed every 250 ms and rescans files every second, only while at least one client is connected. An unknown or malformed cursor is treated like a reset.
  - Writes made through the server itself (in its own process) are in the feed immediately; writes by other processes and worktrees arrive within about a second.

### 6.5 Build: single binary, embedded UI (verified)

```
web/index.html, web/app.tsx, web/style.css   React 19 (decided), plain CSS, no other UI libraries
scripts/build-web.ts                         Bun.build → web/dist/{index.html,index.js,index.css}
                                             (relative public path, minified, NODE_ENV=production)
src/web-assets.ts                            imports web/dist/* with { type: "file" }
bun run build                                build-web --force, then bun build src/cli.ts --compile
```

- `web/dist/` is a build output and is not committed (it is matched by the `dist` line in `.gitignore`).
- `bunfig.toml` preloads `scripts/build-web.ts` for `bun test`, which rebuilds `web/dist` when a source file is newer, so tests and `bun src/cli.ts serve` never run against a missing or stale UI.
- The bundle is about 230 KB of JavaScript (React included) and 7 KB of CSS; the compiled binary grows by the same.

Verified with a spike (Bun 1.4.3):
- The compiled binary serves the embedded page and assets when copied to another directory.
- The asset URLs are relative and resolve correctly under a path prefix (`/proxy/<port>/`).
- A server-sent events stream with a 4 s heartbeat survives Bun's 10 s idle timeout.

Two traps found and avoided:
- **HTML-import routes** (`routes: {"/": index}`) emit absolute asset URLs (`/chunk-….js`), and `--public-path` does not change that. Behind a path-prefix proxy, those requests miss the proxy.
- **Passing the built `index.html` to `--compile`** bundles it again, with absolute `/$bunfs/…` URLs. The files must be embedded with `with { type: "file" }` instead.

`index.html` carries a small inline script that adds a missing trailing slash (`/proxy/8080` → `/proxy/8080/`), so relative URLs resolve. Verify this survives the build in step 5.

---

## 7. Query and reports

- `query` and `report` run against an **in-memory SQLite snapshot** built from the chosen view each time they run (about 50 ms at 1,000 tickets).
  - It is read-only by construction and never stale.
  - It has no file to keep in sync.
- **Tables:**
  - `tickets`: the v1 columns, plus `conflicts` and `branches`.
  - `comments`: as in v1.
  - `events`: the ledger events, replacing v1's feed table.
  - `statuses`: the configured statuses (`name`, `position`, `done`), so templates need not name the done statuses.
  - `pins`: the pinned tickets of every list (`list`, `ticket_id`, `note`, `pinned_by`, `pinned_at`).
  - `workstreams`, `workstream_tickets`, `journal`: the workstreams with their state as JSON, their ticket sets, and every journal entry (`docs/workstreams-design.md` §8.4).
- **Reports** are one definition for agents and people:
  - A template is `<name>.sql` plus `<name>.md`. The SQL declares parameters, `-- @param: name` (required), `-- @param: name = default` (a numeric default makes it a whole number) or `-- @param: name = a | b` (choices, the first is the default), then named queries, `-- @section: name`. The Markdown places each section with `{{name}}`.
  - Built in, embedded in the binary: `activity` (by day or week from the events: opened, closed, comments, tickets touched, moves between statuses, actors; then the tickets closed and opened, and each actor's work), `summary`, `weekly`, `component` and `workstreams` (active workstreams, their open tickets, recent journal entries). A project adds or replaces templates in `.tickets/templates/`; an untouched copy of a template an earlier installer put there is ignored.
  - One run returns `{template, source, title, scope, generated_at, params: [{name, default, choices, value}], sections: {name: [row]}, layout: [{text} | {section}], markdown}`. `tkt report` prints `markdown`; `--json` prints it all; `GET api/reports/<name>` returns it to the web page, which draws `layout`.
  - Dates are bucketed in the local time zone of the machine running tkt.

---

## 8. Migration from v1

**`tkt migrate [--dry-run]`:**
- It reads every v1 file first. If any cannot be read (or ids clash), it stops before writing anything and lists the files to fix.
- Each v1 file becomes:
  - a `migrate` event with all non-empty fields, labels and the description, dated `created_at` and recorded as the reporter;
  - one `comment` event per comment, with its original author and time.
- Unknown v1 keys become fields. v1 `rev` values are dropped.
- Values that the current `config.yml` does not allow are kept as-is and reported, not refused; `tkt config validate` lists them afterwards.
- The events are written with the ledger's `appendAs` (a given actor and time; the clock still moves past the parents).
- Then it deletes the v1 file from the working tree, after copying it to `<git-common-dir>/tkt/v1-backup/<time>/`. Untracked v1 files are not in git, so the copy is the only way back for them.
- Finally it deletes v1's `tickets.db`, adds the v2 lines to `.tickets/.gitignore` and renders the view. The user reviews `git status .tickets`, then runs `git add .tickets` (which stages the deletions too) and commits.

**It is idempotent:**
- For a ticket that already exists as a stream, it adds only what a late branch changed in the v1 file. A v1 file holds every field, so the comparison is three-way: values that differ from what the first migration recorded (the base) *and* from the current value are written in one `migrate` event; labels likewise. Later v2 changes to other fields are kept.
- Comments not yet present are added, matched by author and text.
- So a late branch that edited a v1 file merges like this (tested):
  - git reports a modify/delete conflict;
  - keep the v1 file (`git add` it);
  - run `tkt migrate`;
  - `git add .tickets` and commit.

**Guards:**
- v2 refuses every other command, except `config validate`, while v1 ticket files exist, telling the user to run `tkt migrate`.

**History:**
- v1 history stays in `git log` of the old paths.
- The migration commit is one recognisable step ("ticket: migrate to v2").

---

## 9. Changes the ledger needs (found while specifying)

1. **"One of" conditions** (claim: status ∈ `claimable`). `ifFields` values may be a list. They are checked under the lock, like the others.
2. **Refuse a newer live store** instead of rebuilding it. Today an older tkt that meets a newer schema drops and rebuilds it. Two tkt versions on one machine would then rebuild in turn, and every factory watcher would get exit 4 again and again. The fix: open it and stop, saying "upgrade tkt".
3. **Busy as its own error:** `LedgerBusy` (code 5) when `BEGIN IMMEDIATE` times out.
4. **A change hook:** apply/record reports which streams changed, for the rendered view and the event stream.
5. **"Here" per event:** whether the event is in the reader's own worktree, derived from `where`. Used for the `here` flags and `--unmerged`.

---

## 10. Step 5 plan

Each step lands with its tests. The contract tests (`test/contract/`, see the contract §12) are written alongside the commands they cover.

1. The ledger changes in §9.
2. The ticket layer: model, config validation and workflow, `new` / `update` / `comment` / `show` / `list` / `log` / `changes`, JSON shapes, exit codes.
3. `claim` / `release`, `--ready`, `--conflicted`, `--unmerged`, `require_actor`.
4. `query` / `report` snapshots; `config validate`.
5. Rendered view and git hooks.
6. `migrate`, then migrate this repository's own tickets as the first real run.
7. `serve`: API, event stream, security tests (host, origin, content type, If-Match).
8. Web UI.
9. Docs: user guide, developer guide, the CLAUDE.md block, then rebuild the installer.
10. The `/tkt` and `/bug` commands become one portable **tkt skill** (`.claude/skills/tkt/`), embedded in the binary: `tkt init` installs it, `tkt migrate` updates it and retires the old commands. It documents the tool, its gotchas and limits; the workflow is left to the user of tkt (a factory, a project's CLAUDE.md).

---

## 11. Decisions (settled 2026-12-08)

1. **Dependencies (F9): ship `depends_on` and `list --ready` in v2.0.** It is small (one set field and one filter), and it keeps the plan inside the record.
2. **A ticket closes in the pull request** (factory protocol, contract §7 P4). The agent's last commit sets the final status, so the ticket closes exactly when the code merges, and a revert reopens it.
3. **UI library: React 19**, bundled into the binary.
