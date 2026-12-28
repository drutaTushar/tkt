
# cctiketsys — Project Guide

## Ticket System

Tickets live in `.tickets/` as an event record: every action on a ticket (filing, field change, comment, claim) is a small immutable text file, committed with the code it describes. tkt computes the current state from those files. Docs: `docs/user-guide.md`; limits: `docs/limitations.md`.

**Binary**: `./bin/tkt` (`./bin/tkt help` lists every command). Every command takes `--json`; use it when you parse output.
**Skill**: `.claude/skills/tkt/` is the full guide to using tkt (rules, gotchas, limits, JSON shapes). It is also the skill `tkt init` installs in other repositories, embedded in the binary from this directory: edit it here, rebuild, and `tkt migrate` delivers it.
**Config**: `.tickets/config.yml` defines the valid components, severities, priorities, types, statuses, labels, environments, team and workflow. Read it before creating or updating tickets; never invent values.

### Quick reference

| Task | Command |
|---|---|
| Read a ticket | `./bin/tkt show <ID>` (or `Read .tickets/.view/<ID>.md`: a read-only cache, may be stale) |
| History of a ticket | `./bin/tkt log <ID>` |
| List open tickets | `./bin/tkt list --status open` |
| List critical | `./bin/tkt list --status open --severity Critical` |
| Ready to work on | `./bin/tkt list --ready` |
| Conflicted / not merged here | `./bin/tkt list --conflicted` / `./bin/tkt list --unmerged` |
| SQL query (read-only) | `./bin/tkt query "SELECT ..."` (run `./bin/tkt schema` first) |
| File a bug | `./bin/tkt new bug --title "..." --severity Major --component Auth` |
| File with a long description | `./bin/tkt new bug --stdin` with a JSON object (`{"title": ..., "description": ...}`) in a quoted heredoc |
| Update a ticket | `./bin/tkt update <ID> --status closed` |
| Labels | `./bin/tkt update <ID> --add-label regression --remove-label mobile` |
| Update only if unchanged | `./bin/tkt update <ID> --status closed --if-rev 4` |
| Rewrite the description | `./bin/tkt update <ID> --description "..." --if-rev 4` (`--if-rev` required) |
| Claim / release | `./bin/tkt claim <ID>` / `./bin/tkt release <ID>` |
| Add a comment | `./bin/tkt comment <ID> "text"` (or `--stdin`) |
| What changed since I looked | `./bin/tkt changes --since <cursor>` |
| Activity by day / week | `./bin/tkt report --template activity` (`--by week --last 8`; `--json` for the rows) |
| Other reports | `./bin/tkt report --list`; `--template summary` (also `weekly`; `component --component Auth`) |
| Pin a ticket to come back to (only when the user asks) | `./bin/tkt pin <ID> --note "why"` (`--to <list>`; default list: your actor) |
| What's pinned / unpin | `./bin/tkt pins` / `./bin/tkt unpin <ID>` (`--done`: the done ones) |
| Workstreams: where a story stands | `./bin/tkt ws` / `./bin/tkt ws <name>` (`--section phases.p3`, `--log --since <time>`) |
| Journal headlines / whole entries | `./bin/tkt journal <name> --last 10` / `./bin/tkt journal <name> 14..17` (`--kind`, `--grep`, `--since`) |
| Record a step (entry + state patch + tickets, atomic) | `./bin/tkt record <name> --stdin` with `{"entry": {...}, "state": {...}, "tickets": {"add": [...]}}` |
| Shapes (optional standards) | `./bin/tkt ws --shapes` / `./bin/tkt ws --shape feature`; the repo's own in `.tickets/shapes/` |
| Validate | `./bin/tkt config validate` |
| Web interface | `./bin/tkt serve` (127.0.0.1 only; prints its URL) |

### Rules
- Never create, edit or delete files under `.tickets/` with Edit/Write or by hand; always go through `tkt`.
- Set `TKT_ACTOR` to a distinct name per agent or session; it is recorded on every change.
- Every ticket has a `rev`. If you change a ticket based on what you read earlier, pass `--if-rev <rev you read>` (or `--if field=value`, e.g. `--if assignee=$TKT_ACTOR`). Exit **3** means it changed meanwhile: the error lists what changed. Re-read, reconsider, retry.
- Exit **5** means busy (write lock not acquired in time); retry. Exit **4** from `changes` means the index was rebuilt: re-read what you care about.
- Comments never conflict; no condition needed.
- `list`, `show` and `query` see the live view: every worktree and unmerged local branch on this machine. Add `--branch` to see only this checkout. A ticket closed on an unmerged branch shows as closed but "not merged here".
- Never run `git clean`, `git stash -u` or `git reset --hard` while there are uncommitted ticket changes: they are new files and would be deleted.

### When to proactively suggest filing a ticket
- You discover a bug while reading or changing code
- A test is failing for a known unfiled reason
- User says "I'll fix this later" about a real issue
- A TODO/FIXME comment references an unfiled problem

### Commit convention
Commit ticket changes with the code they describe, and always add the whole `.tickets` directory:
```
git add .tickets <code paths>
git commit -m "fix: ...; close <ID>"

# Ticket-only commits:
git add .tickets
git commit -m "ticket: add <ID> — <title>"
git commit -m "ticket: close <ID>"
```

### Report templates
The built-in reports (`activity`, `summary`, `weekly`, `component`) are `src/reports/<name>.sql` + `.md`, embedded in the binary; the web interface's Reports page shows the same reports. A project adds its own, or replaces a built-in one, in `.tickets/templates/`. The SQL file declares parameters (`-- @param: by = day | week`) and named result sets (`-- @section: name`); the MD file places them with `{{name}}`. Built-in variables: `{{date}}`, `{{project.name}}`, `{{project.repo}}`; every parameter and `--flag value` is `{{flag}}` in both files.

### The index is a cache
The event files are the record. tkt keeps a disposable index in `.git/tkt/` (never committed) in sync automatically; it notices commits, checkouts, pulls, other worktrees and deleted files. `./bin/tkt sync` forces a refresh; `./bin/tkt sync --rebuild` recreates it. Pins are kept next to it (`.git/tkt/_tickets.pins.jsonl`): not committed, kept by `sync --rebuild`, lost if `.git/tkt/` is deleted.

### Build the binary
```bash
~/.local/share/reflex/bun/bin/bun run build      # builds the web UI, then bin/tkt
```

---

## Bun

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Frontend

Use HTML imports with `Bun.serve()`. Don't use `vite`. HTML imports fully support React, CSS, Tailwind.

Server:

```ts#index.ts
import index from "./index.html"

Bun.serve({
  routes: {
    "/": index,
    "/api/users/:id": {
      GET: (req) => {
        return new Response(JSON.stringify({ id: req.params.id }));
      },
    },
  },
  // optional websocket support
  websocket: {
    open: (ws) => {
      ws.send("Hello, world!");
    },
    message: (ws, message) => {
      ws.send(message);
    },
    close: (ws) => {
      // handle close
    }
  },
  development: {
    hmr: true,
    console: true,
  }
})
```

HTML files can import .tsx, .jsx or .js files directly and Bun's bundler will transpile & bundle automatically. `<link>` tags can point to stylesheets and Bun's CSS bundler will bundle.

```html#index.html
<html>
  <body>
    <h1>Hello, world!</h1>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
```

With the following `frontend.tsx`:

```tsx#frontend.tsx
import React from "react";
import { createRoot } from "react-dom/client";

// import .css files directly and it works
import './index.css';

const root = createRoot(document.body);

export default function Frontend() {
  return <h1>Hello, world!</h1>;
}

root.render(<Frontend />);
```

Then, run index.ts

```sh
bun --hot ./index.ts
```

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.
