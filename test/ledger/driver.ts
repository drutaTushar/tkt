#!/usr/bin/env bun
// Test driver: runs one ledger operation in its own process, from the current
// directory (a worktree). Prints JSON on stdout; exit 3 on conflict.
//   LEDGER_DIR (default ".tickets"), TKT_ACTOR, LEDGER_NOW_OFFSET_MS (clock skew)
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseEvent } from "../../src/ledger/event";
import { Ledger, LedgerError } from "../../src/ledger/ledger";

const [cmd, ...a] = process.argv.slice(2);
const skew = Number(process.env.LEDGER_NOW_OFFSET_MS ?? 0);
const open = () => Ledger.open({ dir: process.env.LEDGER_DIR ?? ".tickets", now: () => Date.now() + skew });
const out = (v: unknown) => console.log(JSON.stringify(v));
const kill = () => process.kill(process.pid, "SIGKILL");

try {
  switch (cmd) {
    case "append": {
      const r = open().append(a[0]!, JSON.parse(a[1]!), a[2] ? JSON.parse(a[2]) : {});
      out({ id: r.id, rev: r.rev, path: r.path });
      break;
    }
    case "batch": {
      out(open().batch(JSON.parse(a[0]!)).map((r) => ({ id: r.id, rev: r.rev })));
      break;
    }
    case "crash-append": // die after the file is written, before the index commits
      open().append(a[0]!, JSON.parse(a[1]!), {}, { afterWrite: kill });
      break;
    case "crash-batch": { // die after writing n files of the batch
      const n = Number(a[1]);
      open().batch(JSON.parse(a[0]!), { afterWrite: (i) => { if (i + 1 === n) kill(); } });
      break;
    }
    case "read": {
      const v = open().read(a[0]!, { scope: (a[1] as any) ?? "live" });
      out(v && { ...v, events: v.events.map((e) => e.id) });
      break;
    }
    case "list":
      out(open().list({ scope: (a[0] as any) ?? "live" }));
      break;
    case "changes":
      out(open().changes(a[0] || undefined, Number(a[1] ?? 1000)));
      break;
    case "wait": {
      const l = open();
      console.log("waiting");
      out({ changed: await l.wait(a[0]!, Number(a[1])) });
      break;
    }
    case "hold-lock": { // take the repository write lock and keep it
      const l = open();
      l.db.exec("BEGIN IMMEDIATE");
      console.log("locked");
      if (a[1] === "die") { await Bun.sleep(Number(a[0])); kill(); }
      Bun.sleepSync(Number(a[0]));
      l.db.exec("COMMIT");
      break;
    }
    case "raw-scan": { // read event files directly, like an agent would; count unparsable ones
      const [dir, stream, ms] = [a[0]!, a[1]!, Number(a[2])];
      const end = Date.now() + ms;
      let files = 0, bad = 0;
      while (Date.now() < end) {
        for (const f of readdirSync(dir)) {
          if (f.startsWith(".") || !f.endsWith(".md")) continue;
          try { parseEvent(readFileSync(join(dir, f), "utf8"), stream, f.slice(0, -3)); files++; }
          catch (e: any) { if (e.code !== "ENOENT") bad++; }
        }
      }
      out({ files, bad });
      break;
    }
    default:
      console.error(`unknown command ${cmd}`);
      process.exit(2);
  }
} catch (e: any) {
  console.error(e.message);
  process.exit(e instanceof LedgerError ? e.code : 1);
}
