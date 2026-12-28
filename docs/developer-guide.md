# tkt — Developer Guide

How tkt v2 is built, and how to change it. Read the [user guide](user-guide.md) first. The reasoning behind the design is in [`ledger-design.md`](ledger-design.md) and [`tkt-v2-spec.md`](tkt-v2-spec.md); the promises made to agent factories are in [`factory-contract.md`](factory-contract.md); everything tkt does not do is in [`limitations.md`](limitations.md).

---

## 1. Principles

1. **The record is readable text in git.** Every action is one immutable event file, committed with the code. History is `git log`; merges are file unions and never conflict. Binary stores in the repository are rejected because their diffs are unreadable.
2. **Current state is computed, never stored in the record.** A ticket's state is a deterministic fold of its events. The same set of events gives the same state on every machine, whatever the merge path.
3. **Stale reads are allowed; stale writes are refused.** Readers never lock. Writers serialize on one lock per repository and may state what they believe (`--if-rev`, `--if field=value`); if it no longer holds, nothing is written and the caller is told what changed.
4. **On one machine, everyone sees everything.** Every command reads the live view: all worktrees, local branches and `origin`'s default branch, committed or not. That is what lets many agents in many worktrees coordinate without a server.
5. **Config drives everything enumerable.** No component, severity, status, label or workflow state is hard-coded. All of them come from `.tickets/config.yml`.
6. **One binary, no services.** tkt reads and writes local files and a local SQLite cache. The web interface is embedded in the same binary and listens on 127.0.0.1 only. tkt never depends on minirex or any external service.
7. **Minimalism.** Prefer one mechanism that composes over several special cases. Every feature has to justify the code and the documentation it costs.
8. **A versioned contract.** `--json` shapes, exit codes and the protocols in the factory contract are an interface (`CONTRACT = 1`). Human-readable output is not.

## 2. Layers

```
  cli.ts ── commands/*.ts ─┐
  serve.ts (HTTP + SSE) ───┼──▶ tickets.ts ──▶ ledger/ledger.ts ──▶ files under .tickets/
  view.ts (rendered view) ─┘   (ticket model,   (generic event       + live store in
  snapshot.ts, report.ts        config, JSON)    ledger: fold,        <git-common-dir>/tkt/
                                                 lock, feed, git)
```

- **`src/ledger/`** knows nothing about tickets. It stores *streams* of events, folds them, indexes every worktree and branch, and provides the lock, revs and the change feed. It is tested on its own (`test/ledger/`).
- **`src/tickets.ts`** is the ticket model on top: fields, validation against the config, the workflow, conditions, and the JSON shapes of the contract.
- **Commands, the server, the rendered view and the snapshot** are thin users of `Tickets`.

## 3. Repository layout

```
src/
  cli.ts                  Entry point: dispatch, --json mode, errors → exit codes, help text
  tickets.ts              Tickets: the ticket model over the ledger (read, write, claim, JSON shapes)
  config.ts               Load .tickets/config.yml; workflowOf() fills and checks the workflow section
  flags.ts                Shared --flag parser: rejects unknown flags; SWITCHES never take a value
  errors.ts               TktError(message, code, changes) and the EXIT codes
  out.ts                  Output conventions: print(json, text), warn, fail (JSON errors on stderr)
  render.ts               Human-readable output (tables, ticket, log, feed, .view files)
  view.ts                 The rendered view in .tickets/.view/, in every worktree
  snapshot.ts             In-memory SQLite snapshot for query and report
  report.ts               Report templates (built-in and the project's): parameters, sections, run → JSON + Markdown
  pins.ts                 Pins: the append-only pins file next to the live index; read (fold), write, lists
  ws.ts                   Workstreams: a second ledger at .tickets/ws/; the state fold, journals, record, shapes
  shapes/                 The built-in starter shapes (feature, investigation, migration), embedded in the binary
  mcp.ts                  MCP: the two tools (record, read), JSON-RPC handling, tkt mcp (stdio)
  reports/                The built-in report templates (<name>.sql + <name>.md), embedded in the binary
  serve.ts                tkt serve: HTTP API, server-sent events, security checks
  web-assets.ts           Embeds web/dist/* in the binary
  skill.ts                Embeds the Claude Code skill; install (init), update and retire v1 commands (migrate)
  markdown.ts, schema.ts  v1 ticket parser, kept only for tkt migrate
  commands/               One file per command (init, new, list, show+log+query, update+comment+claim+release,
                          changes, sync, report, pins (pin+unpin+pins), ws (ws+journal+record), config,
                          schema, migrate)
  ledger/
    ledger.ts             Ledger: live store, scan, fold cache, append, conditions, feed, branches
    event.ts              Event file format, ids, shards, validation
    fold.ts               Events → state: registers, observed-remove sets, conflicts
    git.ts                Reads git's own files (worktrees, refs, packed-refs) and runs git for trees and merge bases
    fsutil.ts             Atomic writes, fsync
.claude/skills/tkt/       The Claude Code skill (SKILL.md, reference.md): this repository's own copy is the source
web/
  index.html, app.tsx, style.css   The web UI (React 19, plain CSS)
  ws-render.ts            How workstream states are drawn: status tones, test results, sets of like objects, section roles, display hints
  icon.svg                tkt's icon: the page's favicon, and for other projects (minirex, portfolio)
  dist/                   Build output, not committed
scripts/build-web.ts      Builds web/ into web/dist/
test/
  ledger/                 The ledger on its own, including multi-process and git scenarios
  tkt/                    Commands end to end (cli, view, migrate, serve, skill); harness.ts
  contract/               The factory contract: shapes, exit codes, protocols P1–P8, guarantees
  markdown.test.ts        The v1 parser (migrate)
```

## 4. The ledger

### 4.1 Event files

```
.tickets/<shard>/<stream>/<event-id>.md
  shard     one hex digit: FNV-1a hash of the stream id (keeps directories small)
  stream    the ticket id: YYYYMMDD-<8 hex> (migrated v1 tickets keep YYYYMMDD-<4 hex>)
  event id  <UTC timestamp>-<actor slug>-<8 hex>, e.g. 20261208T061002.017Z-agent1-03bd5c2e
```

```markdown
---
op: update
actor: agent2
parents: [20261208T061002.017Z-agent1-03bd5c2e]
set:
  status: in-progress
add:
  labels: [ui]
remove:
  labels: [mobile]
body_is: description          # optional: the body is the new value of this field
---

<free text: a comment, or the new description>
```

Files are written once (atomically: temp file, fsync, rename) and never changed. `parents` are the stream's heads in the live view when the event was written. A writer's timestamp is always later than its parents', so id order is time order even with skewed clocks. The ledger trims trailing whitespace from bodies.

### 4.2 The fold (`fold.ts`)

A pure function of the *set* of events:
- **Order:** topological through `parents`, ties broken by id.
- **Registers** (`set`, `body_is`): a write supersedes the writes to the same field that it descends from. The writes nobody superseded form the frontier. One distinct value → that value; several → a **conflict**: the latest is shown, the others are reported as alternatives, and any later write descending from all of them resolves it.
- **Sets** (`add`/`remove`): observed-remove. An element is present if some add of it is not an ancestor of a remove of it, so a concurrent add wins.
- Parents outside the set (on a branch not merged here) are ignored and reported as `missing`.

### 4.3 The live store

`<git-common-dir>/tkt/_tickets.db` (named after the ticket directory; `.tickets/.live/live.db` without git) is SQLite in WAL mode, shared by every worktree of the repository on the machine. It holds:
- the **write lock** (`BEGIN IMMEDIATE`), one per repository;
- an **index** of which event files exist in which worktree, and which events each unmerged branch adds since its merge base with the current checkout;
- the **live view**: the fold of the union of all of those, cached per stream;
- the **rev** of every stream (the feed sequence number of its last change) and the **change feed**, identified by an *epoch*. A cursor is `epoch:seq`.

It is a cache: deleting it loses nothing but feed history (`sync --rebuild` starts a new epoch, and old cursors get exit 4). A store created by a newer tkt is refused rather than rebuilt back and forth.

### 4.4 Reads and writes

- **Reads** first run a lock-free scan: directory mtimes in every worktree, and git refs and HEADs. Only when something moved (a commit, checkout, pull, another process's write, a deleted worktree) is the change applied under the lock. With nothing moved, a scan costs a few milliseconds and runs no git process.
- **Writes** (`append`, `appendAs`, batches) hold the lock across scan → check conditions → write files → index → commit. Conditions (`ifRev`, `ifFields` with alternatives, `create`) are checked against the live view; a conflicted field never satisfies `ifFields`. A failed condition throws `LedgerConflict` with the feed rows since the expected rev; a lock not acquired within `busyTimeoutMs` throws `LedgerBusy`.
- **Scopes:** `live` (everything on the machine) or `branch` (only what is in the current checkout).
- **Hooks for the layers above:** `onChange(streams)` after any change this process notices, and `onWarning(message)`.

See `ledger-design.md` for why it is built this way, and the alternatives that were rejected.

## 5. The ticket layer (`tickets.ts`)

- **Fields.** `SCALAR_FIELDS` are registers (title, type, status, severity, priority, component, assignee, reporter, environment, affected_version, reproducible, repro_rate, date_observed, screenshot, logfile). `SET_FIELDS` are `labels` and `depends_on`. The description is the body of an event with `body_is: description`; comments are bodies of `comment` events. Unknown keys are kept as registers.
- **Validation.** `canonical()` maps values to the config's spelling (case-insensitive) and rejects unknown ones; `canonicalSet()` does the same for labels, and checks `depends_on` ids exist.
- **Writes.** `create` (retries on id collision), `update(id, Change, Conditions)`, `comment`, `claim` and `release`. A `Change` is `{set, sets, add, remove, description}`: `sets` replaces a whole set (the ticket layer turns it into adds and removes against what it saw). An update that changes nothing writes nothing but still checks its conditions, with the same answer a real write would give.
- **Actor.** `TKT_ACTOR`, else `$USER`, slugged. `withActor(actor, fn)` runs writes as another actor; the server uses it for `--actor-header`. With `require_actor: true`, writes fail without `TKT_ACTOR`.
- **Errors.** `guard()` turns ledger errors into `TktError` with exit codes 3 (conflict, with `changes`), 5 (busy) or 1.
- **Shapes.** `Ticket`, `ListItem`, `WriteResult`, `LogEntry` and `ChangeRow` are the contract's JSON shapes (factory contract §5.3). Changing them is a contract change (§11).

### Pins (`pins.ts`)

Pins are working memory, not ticket state, so they are not in the ledger: pinning must not bump a ticket's rev (that would fail other agents' `--if-rev` writes), add event files or need a commit. They are one append-only JSONL file next to the live index, `<git-common-dir>/tkt/<ledger>.pins.jsonl` (`pinsPath()`): shared by the worktrees of a clone, untouched by `sync --rebuild`, which only empties the database. Each line is `{at, actor, op: pin|unpin, list, id, note?}`; `readPins()` folds them, the last line per (list, ticket) winning, a re-pin keeping the first `pinned_at` and `pinned_by` and changing the note only when it has one. A command appends all its lines in one `appendFileSync`, so concurrent writers never interleave and need no lock. `pinLists()` joins the pins with the list items of a scope (the shape of `tkt pins --json` and `GET api/pins`); the snapshot gets a `pins` table. The server's event stream sends `event: pins` when the file's size or mtime changes.

### Workstreams (`ws.ts`)

Design and reasoning: `docs/workstreams-design.md`. Workstreams use a second `Ledger` rooted at `.tickets/ws/` (its own live store, `_tickets_ws.db`, lock and feed), so ticket revs and the ticket feed are untouched. Per workstream there are two streams: `s.<name>` (the state) and `j.<name>` (the journal).

- **State events** carry a JSON merge patch in the body (`body_is: replace`), and the ticket set as the ledger's `add`/`remove` on `tickets`. `foldState()` turns a stream's events into the document: every leaf (a scalar or an array) at a path is a register; a `set` or `null` at a path supersedes earlier ops at or below it, and an object at a path supersedes an earlier scalar at exactly that path. Surviving ops are applied in fold order; keys keep the order they first appeared in. Conflicts are several surviving non-null values at one path, or a scalar next to a concurrent object below it. Deletes never conflict (observed-remove: a concurrent write wins). `test/ws-fold.test.ts` checks it against random DAGs.
- **Journal events** are `op: entry` with the entry as pretty JSON in the body and the number in the frontmatter (`n: "17"`, the ledger's string `extra`). The next number is the live view's highest plus one, written conditional on the journal stream's rev, retried up to 10 times; across machines numbers can repeat.
- **`record()`** validates the request and the ticket ids, folds the state with the patch as a draft event to check the title, status, sizes and the shape, then writes the entry and the state in one `ledger.batch()` (all or nothing; `batchAs` when the server records another actor). A request that changes nothing writes nothing, but a mismatched `if_rev` is still refused.
- **Shapes** are JSON files: the built-ins in `src/shapes/` (imported `with { type: "text" }`), replaced by a project's `.tickets/shapes/<name>.json`; `default.json` applies when the state names none. `checkSchema()` implements the JSON Schema subset listed in the skill's reference. The check runs on the state after the patch and on each new entry by kind; `enforce` throws with every problem, `warn` returns them as warnings. An unknown shape is an error only in the write that sets `shape`.
- **Reads:** `list()`, `get()` (state, sections with who changed them last, conflicts, tickets joined with their live status, the last journal headlines, shape problems), `log()`, `journal()` (headlines or full entries; selectors n, range, last, after, since/until, kind, grep, count, kinds), `shapes()`/`shape()`. The snapshot gets `workstreams`, `workstream_tickets` and `journal` tables; `sync` refreshes or rebuilds the ws ledger too.
- **Display hints:** a shape's optional `display` block (`Display` in `ws.ts`) is checked by `displayOf()` when the shape loads and returned in `get()`'s `shape`. The web page's Dashboard, Tables and Outline views (`web/app.tsx`) use it over the heuristics in `web/ws-render.ts`, which are plain functions tested in `test/ws-render.test.ts`. Generic ignores both.
- **MCP** (`mcp.ts`): `mcpHandle()` answers `initialize`, `ping`, `tools/list` and `tools/call` (a `TktError` becomes `isError: true`), batches and notifications; `tkt mcp` reads newline-delimited JSON-RPC on stdin, and `tkt serve` passes `POST api/mcp` bodies to the same function.

## 6. Rendered view and hooks (`view.ts`, `commands/init.ts`)

After every change the process notices (`onChange`), `renderTickets()` rewrites `.tickets/.view/<id>.md` in **every** worktree, each with its own "not merged here" section. It then compares revs and renders again anything that moved meanwhile (up to five rounds), so a concurrent writer cannot leave a stale file behind. Writes are atomic and skipped when only `rendered_at` would change. A failure never fails the command; it prints a warning that suggests `tkt sync`.

The git hooks installed by `tkt init` run `tkt sync --quiet`, which scans and re-renders this worktree. They call the tkt that installed them (falling back to `tkt` on `PATH`) and always exit 0, because a failing `post-checkout` would fail git. `init` never edits hooks it did not write, nor `core.hooksPath`.

## 7. Query and reports (`snapshot.ts`, `report.ts`)

`query` and `report` build an in-memory SQLite database from `Tickets.history()` on every run (tables `tickets`, `comments`, `events`, and `statuses` from the config, `pins`; DDL in `SNAPSHOT_DDL`), opened `query_only`. Lists become comma-joined text. `tkt schema` prints the DDL and the config's valid values for agents.

A report template is `<name>.sql` (`-- @param:` lines, then queries introduced by `-- @section: name`) and `<name>.md` (placeholders `{{name}}`). The built-in ones are `src/reports/`, imported `with { type: "text" }` by `report.ts`; a project's `.tickets/templates/<name>.*` adds one or replaces the built-in of that name, unless both files are byte-identical to a template an earlier installer copied into projects (`SHIPPED_BEFORE`, sha256), which counts as untouched. `run()` checks parameters, fills `{{var}}` (quote-escaped in SQL), runs each section and returns one `Report`: `sections` (rows), `params` (values used), `layout` (the Markdown file as text blocks and section blocks) and `markdown`. `tkt report` prints the Markdown, or the whole `Report` with `--json`; `GET api/reports/<name>` returns the same object, and the web page draws `layout` with real tables. Write templates so that every section works with the defaults, and keep SQL placeholders inside `'...'`.

## 8. The server and the web UI (`serve.ts`, `web/`)

- **Routing** ignores any proxy prefix: the last `/api/meta|events|tickets|reports|pins|ws|journal|mcp…` in the path is an API route; otherwise the last path segment names an embedded asset, and a path ending in `/` is the page.
- **Security** (spec §6.2): bound to 127.0.0.1; `Host` allowlist (DNS rebinding); `Origin` check on writes; writes must be `application/json` (415 otherwise), which forces a CORS preflight that is never answered; 1 MiB body limit; strict CSP whose `script-src` includes the sha256 of the page's one inline script, computed at startup.
- **Errors → HTTP:** `TktError` code 3 → 409 `{error, changes}`; 5 → 503 with `Retry-After: 1`; "not found" → 404; anything else → 400.
- **Events:** each SSE client polls the feed every 250 ms without scanning; one shared timer runs a ledger scan every second while any client is connected, so changes from other processes and worktrees appear within about a second. Heartbeat every 5 s (Bun closes idle connections after 10 s). Each poll also stats the pins file and sends `event: pins` when it changed; the page then refetches `api/pins`. Likewise `event: ws` when the workstream ledger's cursor moved; the scan timer refreshes that ledger too.
- **Themes** (`web/style.css`): every colour is a variable defined once as `light-dark(light, dark)`, and `color-scheme` chooses: `light dark` by default (the system's setting), fixed by `data-theme` on `<html>`, which the server sets for `--theme`/`TKT_THEME` `light` or `dark`. The CSP hashes only the inline script, so this needs no CSP change. Bun's CSS build compiles `light-dark()` for older browsers. Add new colours as variables; take dark values from minirex's palette.
- **The UI** (`web/app.tsx`) is one React file with hash routing and relative URLs. Ticket text is only ever rendered as text. List refreshes are coalesced (never more than one in flight, cannot be starved by a stream of events), and only the newest response is applied.
- **Build:** `scripts/build-web.ts` runs `Bun.build` on `web/index.html` into `web/dist/index.{html,js,css}` plus `icon.svg`; `src/web-assets.ts` imports them `with { type: "file" }`, which embeds them in the compiled binary. `bunfig.toml` preloads the build script for `bun test`, so it rebuilds `web/dist` when a source is newer. Do not use Bun's HTML-import routes or pass the HTML to `--compile`: both produce absolute asset URLs that break behind a path prefix (spec §6.5).

## 9. The Claude Code skill (`.claude/skills/tkt/`, `skill.ts`)

The skill is part of the product. Its source is this repository's own `.claude/skills/tkt/`; `src/skill.ts` imports both files `with { type: "text" }`, so they are embedded in the binary. `tkt init` writes them into a repository when missing and never replaces a copy that differs; `tkt migrate` replaces them with the binary's version. `migrate` also removes the `/tkt` and `/bug` command files of earlier versions from the repository's `.claude/commands/`, recognised by their exact first line, with a copy in the backup; copies in the home directory are only reported.

The skill documents tkt, the tool, and nothing else: no workflow, which belongs to whoever uses tkt (a factory's prompts, a project's CLAUDE.md). When a change alters behaviour that an agent relies on (a flag, an exit code, a JSON field, a rule or a limit), update `SKILL.md` or `reference.md` in the same change. Keep `SKILL.md` short enough to read in full every time it loads; details go in `reference.md`. The skill tests check that what `init` installs is byte-identical to the source.

## 10. Migration (`commands/migrate.ts`)

Parses every v1 file first (one failure: nothing is migrated). A new ticket becomes a `migrate` event recorded as its reporter at its `created_at`, plus one `comment` event per comment, each with its original author and time (`appendAs`). A ticket that already exists (a v1 file that arrived later from a branch) is diffed three ways against its first migrate event, so later v2 changes are not reverted; comments already present are matched by author and normalized text. The v1 files are copied to `<git-common-dir>/tkt/v1-backup/<time>/`, then removed. Then it brings the rest up to date: the skill (§9), the git hooks, `.tickets/.gitignore`.

## 11. Making changes

**A new ticket field.** Add it to `SCALAR_FIELDS` (or `SET_FIELDS`) in `tickets.ts`; to `canonical()` if it is enumerated, with its list in the config and `tkt init`'s template; to the `new`/`update` flags; to `SNAPSHOT_DDL` and `snapshot()`; to `render.ts`; and, if it should be editable in the browser, to `web/app.tsx`. Update the schema text, the skill's `reference.md`, the user guide and the contract if agents rely on it.

**A new command.** Add `src/commands/<name>.ts` exporting `cmd<Name>(args)`; parse flags with `parseFlags(args, [...allowed])`; open `Tickets.open()` and close it; print with `print(jsonValue, () => text)`; throw `TktError` for expected failures. Add it to the dispatch and the help text in `cli.ts`, test it in `test/tkt/`, and document it in the user guide and the skill.

**A new API route.** Add it in `App.api()` in `serve.ts`, keep it JSON-in/JSON-out, require `If-Match` for anything based on an earlier read, and test it in `test/tkt/serve.test.ts`, including the security checks.

**A new built-in report.** Add `<name>.sql` and `<name>.md` to `src/reports/` and to `BUILT_IN` in `report.ts` (the order there is the order of `tkt report --list` and the web's report menu). Test it in `test/tkt/cli.test.ts` and list it in the user guide §10 and the skill.

**A new limitation.** Whenever a change reveals something tkt does not do, add it to `limitations.md` in the same change.

## 12. Tests

```bash
bun test                                   # everything (builds web/dist first if stale)
bun test test/ledger                       # the ledger alone
bun test test/tkt/serve.test.ts            # one file
TKT_BIN=$PWD/bin/tkt bun test test/contract test/tkt   # against the compiled binary
```

- `test/tkt/harness.ts` creates throwaway repositories (`project()`), worktrees (`worktree()`), and runs tkt as a separate process (`tkt`, `ok`, `spawn`), as `bun src/cli.ts` or as `$TKT_BIN`.
- `test/ledger/driver.ts` runs one ledger operation per process, for races, crashes and lock holding.
- The contract tests (`test/contract/`) are the factory's guarantee: they run every protocol and guarantee through real processes in real worktrees. tkt does not ship if they fail. Run them against the compiled binary before a release.

## 13. Building and releasing

```bash
bun install
bun run build              # web UI, then the compiled binary bin/tkt (about 90 MB, includes Bun)
bash build-installer.sh    # tkt-installer.zip: binary (skill embedded), install.sh, templates; OUT=<path> to write elsewhere
```

Versions: `VERSION` in `tickets.ts` is the release; `CONTRACT` is the factory contract version. Additive changes (new commands, flags, JSON fields) keep `CONTRACT`; removing or changing anything in the contract's §5, §7 or §8 bumps it, with a migration note. The live store has its own schema version; a newer store is refused by an older tkt, so every tkt on a machine must be upgraded together.
