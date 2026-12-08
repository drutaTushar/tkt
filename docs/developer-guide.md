# tkt — Developer Guide

This document covers the architecture, design principles, and extension points for developers who want to understand, modify, or build on `tkt`.

---

## Core principles

**1. Markdown files are the database.**
Every ticket is a `.md` file with YAML frontmatter committed to git. SQLite exists only as a query index. If the database is deleted, `tkt sync` rebuilds it from the markdown files with zero data loss. The reverse is not true.

**2. The ID is not an address.**
Ticket IDs (`YYYYMMDD-XXXX`) encode the date and a random suffix but not the file path. Finding a file requires scanning 10 shard directories — a deliberate tradeoff that decouples the ID from storage layout and avoids merge conflicts from shared counter state.

**3. Config drives everything enumerable.**
No component name, severity, label, or team member is hardcoded anywhere in the binary. All enumerated values come from `.tickets/config.yml`. The yad form, the CLI validator, and the DB schema description all read from the same source.

**4. Stale reads are allowed; stale writes are rejected.**
Readers never lock and always see a complete file. Writers serialize on one lock. A writer can state what it believes (`--if-rev`, `--if field=value`); if that is no longer true, the write is refused and the caller is told what changed. See [Concurrency model](#concurrency-model).

**5. The binary has no network dependencies.**
`tkt` is a compiled Bun binary. It reads local files, writes local files, and runs local SQLite. No HTTP calls, no auth, no external services.

---

## Repository structure

```
src/
  cli.ts                  Entry point — command dispatch, error → exit code
  config.ts               Load and parse .tickets/config.yml
  schema.ts               TypeScript types (Ticket, Comment)
  id.ts                   ID generation, file lookup, shard scan
  markdown.ts             Serialize/parse ticket markdown files (lossless round-trip)
  db.ts                   SQLite index: versioned schema, upsert, events
  store.ts                Write path: lock, atomic write, conditions, index freshness
  flags.ts                Shared --flag parser (rejects unknown flags)
  errors.ts               TktError + exit codes
  commands/
    init.ts               tkt init
    new.ts                tkt new — yad form + flag mode + --json stdin
    list.ts               tkt list — filtered table output
    show.ts               tkt show — print ticket file
    update.ts             tkt update + tkt comment (conditional writes)
    changes.ts            tkt changes — change feed with cursors
    sync.ts               tkt sync — forced full re-index
    query.ts              tkt query — raw SQL
    report.ts             tkt report — file-based template engine
    config.ts             tkt config get/validate/dump
    schema.ts             tkt schema — human+AI-readable DB schema

test/
  markdown.test.ts        Round-trip, escaping, legacy-file and fuzz tests
  cli.test.ts             End-to-end incl. concurrent writers (bun test)

.tickets/
  config.yml              Project-specific configuration (committed)
  .gitignore              Excludes tickets.db* and *.tmp
  <0-9>/                  Shard directories
    YYYYMMDD-XXXX.md      One file per ticket
  templates/
    <name>.sql            SQL query file (named sections)
    <name>.md             Markdown skeleton (placeholders)

.claude/
  commands/
    bug.md                /bug skill definition
    tkt.md                /tkt skill definition
```

---

## ID generation and sharding

**Source:** `src/id.ts`

```
ID format:   YYYYMMDD-XXXX
             └─ date ─┘└─ 4 random hex chars ─┘

Shard:       minute_of_hour % 10   →   directory 0–9
```

```ts
export function generateId(): { id: string; shard: string } {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = randomBytes(2).toString("hex");
  const shard = String(now.getMinutes() % 10);
  return { id: `${date}-${suffix}`, shard };
}
```

**Why minute % 10?**
Date-based sharding concentrates burst filing (sprint end, release day) into a single directory. Hour-of-day has empty shards at night. Minute-within-hour is effectively random — humans don't control what minute they happen to file a ticket. With 10 fixed shards, a project with 500 tickets averages 50 per shard indefinitely.

**Finding a ticket:**
```ts
export function findTicketFile(ticketsDir: string, id: string): string | null {
  for (let s = 0; s < 10; s++) {
    const p = join(ticketsDir, String(s), `${id}.md`);
    if (existsSync(p)) return p;
  }
  return null;
}
```

10 filesystem checks. On any modern OS this is sub-millisecond.

---

## Markdown format

**Source:** `src/markdown.ts`

The format is YAML frontmatter followed by a markdown body. Comments are appended to the body, separated by `---` and a header line.

```
---
<yaml frontmatter>
---

<description (markdown)>

---
### Comment — <author> — <ISO timestamp>

<comment body>
```

**`serialize(ticket)`** builds the file string from a `Ticket` object.  
**`parse(raw)`** reads a file string back into a `Ticket` object.

The invariant is `serialize(parse(serialize(t))) === serialize(t)`, and `parse` returns the original values. `test/markdown.test.ts` checks this, including a fuzz test.

**Frontmatter** is written by a small fixed-order emitter, which keeps diffs minimal. A string is written plain when that is unambiguous. Otherwise it is JSON-quoted: a JSON string is a valid YAML double-quoted scalar, so backslashes, quotes and newlines are all escaped. Values another YAML reader would retype (`true`, `2.10`, `2026-01-01`) are quoted too. Frontmatter is read with `js-yaml` using `FAILSAFE_SCHEMA`, so every scalar stays a string and `2.10` does not become `2.1`. Unknown keys are kept in `ticket.extra` and written back in order.

**Body.** A line matching `### Comment — <author> — <timestamp>` at column 0 is always a comment boundary, and the `---` line directly above it belongs to the delimiter. On write, any content line starting with `\*### Comment — ` gets one extra leading `\`. On read, one is removed. So descriptions and comments may contain `---`, headings, or pasted tickets.

**Legacy files.** Older tkt versions wrote invalid YAML (unescaped backslashes, quotes re-wrapped on every write). If YAML parsing fails, a lenient line parser is used and `ticket.warnings` is set. Values made only of quotes and backslashes (re-quoted empty strings) are read as empty. The next `tkt` write rewrites the file cleanly. `tkt config validate` lists such files.

### Adding a new frontmatter field

1. Add the field to the `Ticket` interface in `src/schema.ts`
2. Add it to `KNOWN_KEYS`, `serialize()` and `parse()` in `src/markdown.ts`
3. Add the column to `DDL` and to `upsertTicket()` in `src/db.ts`, and bump `SCHEMA_VERSION` (existing indexes are dropped and rebuilt automatically)
4. Add it to `cmdSchema()` in `src/commands/schema.ts` for AI visibility

(Fields that only some projects need can live in frontmatter without code changes — they are preserved in `ticket.extra`, but are not indexed.)

---

## Config system

**Source:** `src/config.ts`

`loadConfig(root?)` reads `.tickets/config.yml` using `js-yaml` and returns a typed `TktConfig` object. `findRoot(start?)` walks up the directory tree from the current directory until it finds `.tickets/config.yml`, throwing if not found — this means `tkt` works from any subdirectory in the project.

`toYadList(values, defaultVal?)` formats an array as a yad combo-box string: `"Value1!Value2!^DefaultValue!Value3"` where `^` marks the pre-selected item.

---

## Concurrency model

**Source:** `src/store.ts`

| Concern | Mechanism |
|---|---|
| Partial reads | `atomicWrite()`: write `.<name>.<pid>.<rand>.tmp`, `fsync`, `rename` over the target, `fsync` the directory. New tickets use `link()` instead of `rename`, which fails if the id already exists. |
| Lost updates | All writes run inside `BEGIN IMMEDIATE` on `tickets.db`. That is SQLite's cross-process write lock: it waits up to `busy_timeout` and the OS releases it if the process dies. One lock for the whole repo: writes take milliseconds, so finer locks would add complexity without gain. |
| Stale writes | `rev` in frontmatter, incremented by every write. `mutateTicket(store, id, fn, {ifRev, ifFields})` checks the conditions under the lock. If they fail, it throws `ConflictError` (exit 3), built from the event log, describing what changed. |
| Index drift | `ensureFresh()` runs before every command. It compares each file's mtime and size with the index (no lock needed for the check) and re-indexes only what changed, under the lock. This covers git pull/checkout, hand edits, deletions, and a writer that died between `rename` and `COMMIT`. |
| Catching up | `events` table (`seq, at, ticket_id, rev, actor, op, data`) is written in the same transaction as each change. `tkt changes --since <epoch>:<seq>`. |

Critical section of a write: read file → check conditions → mutate → `rev++` → atomic write → upsert index → append event → `COMMIT`. The file rename is the commit point. The index can lag a file by at most one in-flight write, and catches up at `COMMIT` or at the next `ensureFresh()`.

**Known limits.** Direct edits to ticket files (editor, agent `Edit`) bypass the lock and don't bump `rev`. The index and feed still pick them up, but `--if-rev` cannot detect them. The lock covers one checkout only: separate clones and git worktrees each have their own `.tickets/`. Changes spanning several tickets are not atomic.

## Database layer

**Source:** `src/db.ts`

SQLite is accessed via Bun's built-in `bun:sqlite`. Tables:

- **`tickets`** — one row per ticket. Columns mirror the frontmatter, plus `file_path`, `file_mtime` and `file_size`, which `ensureFresh()` uses to detect changed files.
- **`comments`** — one row per comment, replaced on every upsert.
- **`events`** — the change feed.
- **`meta`** — `epoch` (random id per index build; part of every feed cursor) and `indexed`.

`openDb(ticketsDir)` sets `busy_timeout` first, then WAL mode (retried by hand on a cold start, because that pragma can return `SQLITE_BUSY` without consulting the busy handler). If `PRAGMA user_version` differs from `SCHEMA_VERSION`, it drops and recreates every table, which also creates a new epoch. All write helpers (`upsertTicket`, `removeTicketByPath`, `addEvent`) must be called inside the store's write transaction.

`tkt query` and `tkt report` set `PRAGMA query_only = ON`: the index mirrors the files and must never be written directly.

### DB is disposable

The database is excluded from git (`.tickets/.gitignore`). It is safe to delete, safe to ignore in backups, and safe to restructure: bump `SCHEMA_VERSION` and every checkout rebuilds its index on the next command. Deleting it resets the change feed: old cursors get exit code 4.

---

## yad form integration

**Source:** `src/commands/new.ts` — `runYad()`

The yad GUI is invoked with `spawnSync`. All dropdowns are built from config at runtime using `toYadList()`. The form has 16 fields.

**Output parsing:** `--quoted-output` prints every field shell-quoted (`'...'`, with `'\''` for embedded quotes). TXT fields are additionally escaped by yad's `escape_str()` (`\n`, `\t`, `\\`). `parseYadOutput()` splits the shell words and decodes the TXT escapes, all in TypeScript. No `bash eval`, no `|`-separated re-joining (a `|` in a title used to shift every later field), and no `printf %b`. The yad form runs before the write lock is taken. Unit-tested in `test/cli.test.ts`.

---

## Report template engine

**Source:** `src/commands/report.ts`

Reports are driven by paired files in `.tickets/templates/`:

- `<name>.sql` — SQL query file with named sections
- `<name>.md` — markdown skeleton with `{{placeholder}}` variables

### SQL section syntax

```sql
-- @section: section_name
SELECT ...;

-- @section: another_section
SELECT ...;
```

Each section is parsed by splitting on `-- @section:` and extracting the name from the first line of each part.

### Placeholder interpolation

`interpolate(template, vars)` replaces `{{key}}` with the corresponding value in the `vars` map. Variables are populated in this order (later entries win):

1. Built-in: `date`, `project.name`, `project.repo`
2. CLI flags: any `--flag value` passed to `tkt report` (e.g. `--component Auth` → `{{component}}`)
3. SQL section results: each section name maps to a rendered markdown table

SQL sections can use `{{flag}}` placeholders themselves — interpolation runs on the SQL before execution. This is how `component.sql` filters by `WHERE component = '{{component}}'`.

### `renderTable(rows)`

Converts a SQLite result array into a GitHub-flavored markdown table. Returns `_None_` for empty result sets.

### Adding a new built-in template

Create `.tickets/templates/<name>.sql` and `.tickets/templates/<name>.md`. No code changes needed — `tkt report --template <name>` picks them up automatically.

---

## Adding a new command

1. Create `src/commands/<name>.ts` exporting a `cmd<Name>(args: string[])` function
2. Import it in `src/cli.ts`
3. Add a `case "<name>": cmd<Name>(args); break;` to the switch
4. Add the command description to the `HELP` string in `src/cli.ts`
5. Rebuild: `bun build src/cli.ts --compile --outfile bin/tkt`

Flag parsing uses `parseFlags(args, allowed?)` from `src/flags.ts`. It supports `--name value`, `--name=value` (use this when the value starts with `--`), repeated flags, and bare `--name`. Pass the `allowed` list so typos fail loudly. Throw `TktError(message, code)` for expected failures; `cli.ts` prints the message and exits with the code (`TKT_DEBUG=1` adds a stack trace). Writes must go through `createTicket()` / `mutateTicket()` in `store.ts`.

---

## Testing

```bash
bun test          # round-trip + fuzz, CLI end-to-end, concurrent writers
```

The CLI tests run `src/cli.ts` in throwaway repos under the system temp dir, including races: 20 concurrent commenters, 10 agents racing for one claim, 50 concurrent creates, readers polling a file during writes, and a cold start on a missing DB.

## Building

```bash
# Requires Bun
~/.local/share/reflex/bun/bin/bun build src/cli.ts --compile --outfile bin/tkt

# Or via npm script (uses the Bun in PATH or BUN_PATH env)
npm run build

# Build the installer zip (compiles binary + stages all assets)
bash build-installer.sh
```

The `--compile` flag produces a single self-contained executable that includes the Bun runtime. The output binary is ~100MB but has no runtime dependencies on the target machine.

---

## Extension points summary

| What to extend | Where | How |
|---|---|---|
| New ticket field | `schema.ts`, `markdown.ts`, `db.ts`, `schema.ts` (cmd) | Add to interface → serialize → parse → DB column → bump `SCHEMA_VERSION` |
| New write operation | `store.ts` `mutateTicket()` | Mutate in the callback, return `{op, data}` for the change feed |
| New command | `src/commands/<name>.ts` + `cli.ts` | Export function, add case to switch |
| New report | `.tickets/templates/<name>.sql` + `.md` | No code change, picked up automatically |
| New config field | `src/config.ts` `TktConfig` interface | Add field, consume where needed |
| New form field | `runYad()` in `new.ts` | Add `--field` to yad args, extend parse block |
| Different shard count | `src/id.ts` `generateId()` + `findTicketFile()` | Change modulus and scan loop upper bound |
| Different ID format | `src/id.ts` `generateId()` | Replace the function body |
