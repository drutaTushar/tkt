
# cctiketsys — Project Guide

## Ticket System

Tickets live in `.tickets/` as markdown files with YAML frontmatter. They are committed to git alongside code.

**Binary**: `./bin/tkt` — run with no args for full command list.  
**Config**: `.tickets/config.yml` defines all valid values for components, severities, priorities, types, labels, environments, and team members. Always read this before creating or updating tickets.

### Quick reference

| Task | Command |
|---|---|
| Read a ticket | `Read .tickets/BUG-0001.md` |
| List open tickets | `./bin/tkt list --status open` |
| List critical | `./bin/tkt list --status open --severity Critical` |
| SQL query | `./bin/tkt query "SELECT ..."` |
| File a bug (GUI) | `/bug` skill |
| File a bug (flags) | `./bin/tkt new bug --title "..." --severity Major --component Auth` |
| Update a ticket | `./bin/tkt update BUG-0001 --status closed` |
| Add a comment | `./bin/tkt comment BUG-0001 "text"` |
| Rebuild DB | `./bin/tkt sync` |
| Summary report | `./bin/tkt report --template summary` |
| Weekly report | `./bin/tkt report --template weekly` |
| Component report | `./bin/tkt report --template component --component Auth` |
| DB schema | `./bin/tkt schema` |
| Validate tickets | `./bin/tkt config validate` |

### When to proactively suggest filing a ticket
- You discover a bug while reading or changing code
- A test is failing for a known unfiled reason  
- User says "I'll fix this later" about a real issue
- A TODO/FIXME comment references an unfiled problem

### Commit convention
```
git add .tickets/<ID>.md .tickets/.counter
git commit -m "ticket: add <ID> — <title>"

# When closing:
git add .tickets/<ID>.md
git commit -m "ticket: close <ID>"
```

### DB schema
Run `./bin/tkt schema` to get the full table schema with valid enum values for each column. Always do this before writing a query — valid values for status, severity, component etc. are project-specific and come from `.tickets/config.yml`.

### Report templates
Templates live in `.tickets/templates/` as paired `.sql` + `.md` files. The SQL file uses `-- @section: name` to define named result sets. The MD file uses `{{name}}` to inject them as markdown tables. Built-in variables: `{{date}}`, `{{project.name}}`, `{{project.repo}}`. Any `--flag value` passed to `tkt report` is also available as `{{flag}}` in both files.

To create a custom report: add `mytpl.sql` and `mytpl.md` to `.tickets/templates/`, then run `./bin/tkt report --template mytpl`.

### DB is a cache
If `tickets.db` is missing, run `./bin/tkt sync` to rebuild from markdown files. The `.md` files are always the source of truth.

### Build the binary
```bash
~/.local/share/reflex/bun/bin/bun build src/cli.ts --compile --outfile bin/tkt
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
