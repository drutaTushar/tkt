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

**4. The binary has no network dependencies.**
`tkt` is a compiled Bun binary. It reads local files, writes local files, and runs local SQLite. No HTTP calls, no auth, no external services.

---

## Repository structure

```
src/
  cli.ts                  Entry point — command dispatch
  config.ts               Load and parse .tickets/config.yml
  schema.ts               TypeScript types (Ticket, Comment, TicketInput)
  id.ts                   ID generation and file lookup
  markdown.ts             Serialize/parse ticket markdown files
  db.ts                   SQLite setup and upsert
  commands/
    init.ts               tkt init
    new.ts                tkt new — yad form + flag mode + --json stdin
    list.ts               tkt list — filtered table output
    show.ts               tkt show — print ticket file
    update.ts             tkt update + tkt comment
    sync.ts               tkt sync — rebuild DB from markdown files
    query.ts              tkt query — raw SQL
    report.ts             tkt report — file-based template engine
    config.ts             tkt config get/validate/dump
    schema.ts             tkt schema — human+AI-readable DB schema

.tickets/
  config.yml              Project-specific configuration (committed)
  .gitignore              Excludes tickets.db
  .counter                (removed — IDs are now time+random based)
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

The parser splits on `---` to find frontmatter, then scans for comment blocks. It does not use a YAML library — the frontmatter is simple enough for a line-by-line parser, which avoids a runtime dependency in the compiled binary.

### Adding a new frontmatter field

1. Add the field to the `Ticket` interface in `src/schema.ts`
2. Add it to `serialize()` in `src/markdown.ts` (frontmatter section)
3. Add it to `parse()` in `src/markdown.ts` (field extraction)
4. Add the column to the `CREATE TABLE` statement in `src/db.ts`
5. Add it to the `INSERT OR REPLACE` in `upsertTicket()` in `src/db.ts`
6. Add it to `cmdSchema()` in `src/commands/schema.ts` for AI visibility

---

## Config system

**Source:** `src/config.ts`

`loadConfig(root?)` reads `.tickets/config.yml` using `js-yaml` and returns a typed `TktConfig` object. `findRoot(start?)` walks up the directory tree from the current directory until it finds `.tickets/config.yml`, throwing if not found — this means `tkt` works from any subdirectory in the project.

`toYadList(values, defaultVal?)` formats an array as a yad combo-box string: `"Value1!Value2!^DefaultValue!Value3"` where `^` marks the pre-selected item.

---

## Database layer

**Source:** `src/db.ts`

SQLite is accessed via Bun's built-in `bun:sqlite`. Two tables:

**`tickets`** — one row per ticket, columns mirror the frontmatter fields plus `file_path` (the absolute path to the `.md` file, set during sync and create).

**`comments`** — one row per comment, foreign-keyed to `tickets.id`. Deleted and re-inserted on every upsert to keep them in sync with the markdown file.

`openDb(ticketsDir)` creates the database file and runs `CREATE TABLE IF NOT EXISTS` — safe to call repeatedly. WAL mode is enabled for better concurrent read performance.

`upsertTicket(db, ticket, filePath?)` is the only write function. It is called from three places: `cmdNew`, `cmdUpdate/cmdComment`, and `cmdSync`. The sync command passes the actual file path; the others pass the path they just wrote.

### DB is disposable

The database is excluded from git (`.tickets/.gitignore`). Any team member can regenerate it:

```bash
./bin/tkt sync
```

This makes the DB safe to delete, safe to ignore in backups, and safe to restructure — just update the schema and re-sync.

---

## yad form integration

**Source:** `src/commands/new.ts` — `runYad()`

The yad GUI is invoked with `spawnSync`. All dropdowns are built from config at runtime using `toYadList()`. The form has 16 fields.

**Output parsing challenge:** yad's `--quoted-output` wraps TXT (multiline) fields in single quotes with newlines escaped as literal `\n`. Single-quoted strings in bash do not interpret escape sequences, so after `eval "set -- <yad output>"`, the description variable contains literal `\n` characters.

**Solution:** Fields 1–15 (all single-line) are extracted via a pipe-separated echo. Field 16 (the multiline description TXT) is written to a temp file using `printf '%b'`, which interprets `\n` as actual newlines before writing:

```bash
eval "set -- <yad output>"
echo "$1|$2|...|${15}"           # fields 1-15, pipe-separated
printf '%b' "${16}" > /tmp/desc  # field 16 with newline interpretation
```

The temp directory is cleaned up immediately after reading.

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

Flag parsing is done ad-hoc in each command with the local `parseFlags()` helper. There is no shared argument parsing framework — keep commands simple enough that this isn't needed.

---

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
| New ticket field | `schema.ts`, `markdown.ts`, `db.ts`, `schema.ts` (cmd) | Add to interface → serialize → parse → DB column |
| New command | `src/commands/<name>.ts` + `cli.ts` | Export function, add case to switch |
| New report | `.tickets/templates/<name>.sql` + `.md` | No code change, picked up automatically |
| New config field | `src/config.ts` `TktConfig` interface | Add field, consume where needed |
| New form field | `runYad()` in `new.ts` | Add `--field` to yad args, extend parse block |
| Different shard count | `src/id.ts` `generateId()` + `findTicketFile()` | Change modulus and scan loop upper bound |
| Different ID format | `src/id.ts` `generateId()` | Replace the function body |
