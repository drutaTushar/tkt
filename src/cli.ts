#!/usr/bin/env bun
import { cmdChanges } from "./commands/changes";
import { cmdConfig } from "./commands/config";
import { cmdInit } from "./commands/init";
import { cmdList } from "./commands/list";
import { cmdMigrate } from "./commands/migrate";
import { cmdNew } from "./commands/new";
import { cmdPin, cmdPins, cmdUnpin } from "./commands/pins";
import { cmdReport } from "./commands/report";
import { cmdSchema } from "./commands/schema";
import { cmdLog, cmdQuery, cmdShow } from "./commands/show";
import { cmdSync } from "./commands/sync";
import { cmdClaim, cmdComment, cmdRelease, cmdUpdate } from "./commands/update";
import { cmdJournal, cmdRecord, cmdWs } from "./commands/ws";
import { cmdMcp } from "./mcp";
import { cmdServe } from "./serve";
import { TktError } from "./errors";
import { LIVE_SCHEMA } from "./ledger/ledger";
import { fail, out, print } from "./out";
import { CONTRACT, VERSION } from "./tickets";

const [, , cmd, ...args] = process.argv;

const HELP = `
tkt ${VERSION}: tickets as an event record in git

Commands:
  init                          Set up .tickets/, git hooks and the Claude Code skill (.claude/skills/tkt); safe to rerun
  new [type] --title "..."      File a ticket: --severity Major --component Auth --labels a,b --depends-on <ID>,...
  new [type] --stdin            Read the fields as a JSON object from stdin
  new ... --ws NAME             ...and add the new ticket to workstream NAME
  list [filters]                --status a,b --severity --priority --component --type --assignee --reporter --env --label
                                --assignee "" (unassigned)  --ready  --conflicted  --unmerged  --branch
  show <ID> [--branch]          The ticket: fields, conflicts, unmerged changes, description, comments
  log <ID>                      Every change, oldest first, with who, when and on which branch
  update <ID> --field value     --status --severity --priority --component --assignee --title --type --environment
                                --affected-version --labels a,b --depends-on <ID>,... --description "..."
                                --add-label x --remove-label y   (only these; --labels replaces the whole list)
         [--if-rev N]           ...only if the ticket is still at rev N (required with --description)
         [--if field=value]     ...only if fields have these values: --if status=open|review,assignee=
  comment <ID> <text>|--stdin   Add a comment (never conflicts)
  claim <ID> [--from <actor>]   Assign to yourself and start (workflow.claimable → workflow.claimed); idempotent
  release <ID> [--from <actor>] Give a claim back (→ workflow.released)
  pin <ID>... [--to LIST]       Pin tickets to come back to (default list: your actor name); --note "why"
  unpin <ID>... | --done        Unpin, from every list or --from LIST; --done: the pinned tickets now done
  pins [LIST]                   Pinned tickets by list, latest first, with status and note (not committed:
                                pins are kept on this machine, for every worktree of the clone)
  ws [NAME]                     Workstreams: a story's summary state, its tickets' progress, its journal
                                (committed). No name: the list (--all: also done). --section PATH, --log [--since T]
  ws --shapes | --shape NAME    Shapes: optional standards (built-in, or .tickets/shapes/NAME.json)
  journal [NAME] [N | N..M]     Journal entries, oldest first, as headlines (--full: whole entries):
                                --last K --after N --since DATE --until DATE --kind K --grep "words" --count --kinds
  record NAME --stdin           One write: {"state": <JSON merge patch>, "entry": {"title": ...},
                                "tickets": {"add": [...], "remove": [...]}, "if_rev": N}  (or JSON as an argument;
                                --add-ticket ID --remove-ticket ID)
  mcp                           MCP server on stdio for workstreams (tools: record, read); opt-in in .mcp.json
  changes [--since <cursor>]    Change feed (--wait <seconds> --ticket <ID> --limit N)
  sync [--rebuild]              Refresh the live index now (normally automatic); --rebuild starts it over
  query <sql> [--branch]        Read-only SQL over a snapshot of the tickets (see: tkt schema)
  report [--template <name>]    A report as Markdown (--json: the rows): activity (--by day|week --last N),
                                summary (default), weekly (--days N), component (--component X)
  report --list                 Every report, built-in and .tickets/templates/, with its parameters
  config get <field>            Print config values
  config validate               Check the record and the live view against config.yml
  config dump                   Dump the config as JSON
  schema                        Query tables and valid values (for AI agents)
  migrate [--dry-run]           Convert v1 ticket files to v2 events; update the skill and hooks (idempotent; keeps a backup)
  serve [--port N]              Web interface on 127.0.0.1 (--allow-host NAME, --actor-header NAME,
                                --theme auto|light|dark); prints {"url","pid"}
  version                       Versions of tkt, the JSON contract and the live store

Every command takes --json: results as JSON on stdout, errors as JSON on stderr.

Environment:
  TKT_ACTOR                     Name recorded on every change (default: $USER). Set one per agent.
  TKT_THEME                     Web interface theme when serve has no --theme: auto (default), light, dark

Exit codes:
  0 ok   1 error   3 conflict (changed since you read it; nothing written)
  4 change-feed cursor reset   5 busy (write lock not acquired in time; nothing written; retry)
`;

out.json = args.includes("--json");

try {
  switch (cmd) {
    case "init":    cmdInit(process.cwd()); break;
    case "new":     await cmdNew(args); break;
    case "list":    cmdList(args); break;
    case "show":    cmdShow(args); break;
    case "log":     cmdLog(args); break;
    case "update":  cmdUpdate(args); break;
    case "comment": await cmdComment(args); break;
    case "claim":   cmdClaim(args); break;
    case "release": cmdRelease(args); break;
    case "pin":     cmdPin(args); break;
    case "unpin":   cmdUnpin(args); break;
    case "pins":    cmdPins(args); break;
    case "ws":      cmdWs(args); break;
    case "journal": cmdJournal(args); break;
    case "record":  await cmdRecord(args); break;
    case "mcp":     await cmdMcp(args); break;
    case "changes": await cmdChanges(args); break;
    case "sync":    cmdSync(args); break;
    case "query":   cmdQuery(args); break;
    case "report":  cmdReport(args); break;
    case "config":  cmdConfig(args); break;
    case "schema":  cmdSchema(); break;
    case "migrate": cmdMigrate(args); break;
    case "serve":   await cmdServe(args); break;
    case "version":
    case "--version":
      print({ tkt: VERSION, contract: CONTRACT, store: LIVE_SCHEMA }, `tkt ${VERSION} (contract ${CONTRACT}, store schema ${LIVE_SCHEMA})`);
      break;
    case undefined: case "help": case "--help": case "-h":
      console.log(HELP);
      break;
    default:
      throw new TktError(`Unknown command "${cmd}". Run tkt help.`);
  }
} catch (e: any) {
  if (process.env.TKT_DEBUG) console.error(e?.stack ?? e);
  if (e instanceof TktError) {
    fail(e.message, e.code, e.changes);
    process.exit(e.code);
  }
  fail(`tkt: ${e?.message ?? e}`, 1);
  process.exit(1);
}
