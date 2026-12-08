#!/usr/bin/env bun
import { cmdInit } from "./commands/init";
import { cmdConfig } from "./commands/config";
import { cmdNew } from "./commands/new";
import { cmdList } from "./commands/list";
import { cmdShow, cmdQuery } from "./commands/show";
import { cmdUpdate, cmdComment } from "./commands/update";
import { cmdSync } from "./commands/sync";
import { cmdReport } from "./commands/report";
import { cmdSchema } from "./commands/schema";
import { cmdChanges } from "./commands/changes";
import { TktError } from "./errors";

const [, , cmd, ...args] = process.argv;

const HELP = `
tkt — project ticket system

Commands:
  init                          Initialize .tickets/ in current repo
  new [type]                    File a ticket (opens yad form)
  new [type] --json             Read ticket fields as JSON from stdin
  new [type] --title "..." --severity Major --component Auth ...
  list [filters] [--json]       List tickets (--status --severity --priority --component --type --assignee --reporter --env)
  show <ID>                     Print full ticket
  update <ID> --field value     Update fields (--status --severity --priority --component --assignee --title
                                --type --environment --affected-version --labels a,b --description "...")
         [--if-rev N]           ...only if the ticket is still at rev N (required with --description)
         [--if field=value]     ...only if fields still have these values, e.g. --if status=open,assignee=
  comment <ID> <text>           Add a comment (append-only, never conflicts)
  changes [--since <cursor>]    Change feed: what changed since your cursor (--ticket <ID> --limit N --json)
  sync                          Fully re-index tickets.db from .md files (normally automatic)
  query <sql> [--json]          Read-only SQL against tickets.db
  report --template <name>      Generate markdown report (summary|weekly|component)
  config get <field> [--yad]    Print config values
  config validate               Check all tickets against config
  config dump                   Dump full config as JSON
  schema                        Print DB schema + valid values (for AI agents)

Environment:
  TKT_ACTOR                     Name recorded as author/actor (default: $USER). Set one per agent.

Exit codes:
  0 ok   1 error   3 conflict (ticket changed since you read it)   4 change-feed cursor reset
`;

try {
  switch (cmd) {
    case "init":    cmdInit(process.cwd()); break;
    case "new":     await cmdNew(args); break;
    case "list":    cmdList(args); break;
    case "show":    cmdShow(args); break;
    case "update":  cmdUpdate(args); break;
    case "comment": cmdComment(args); break;
    case "changes": cmdChanges(args); break;
    case "sync":    cmdSync(); break;
    case "query":   cmdQuery(args); break;
    case "report":  cmdReport(args); break;
    case "config":  cmdConfig(args); break;
    case "schema":  cmdSchema(); break;
    default:        console.log(HELP); break;
  }
} catch (e: any) {
  if (process.env.TKT_DEBUG) console.error(e?.stack ?? e);
  if (e instanceof TktError) {
    console.error(e.message);
    process.exit(e.code);
  }
  console.error(`tkt: ${e?.message ?? e}`);
  process.exit(1);
}
