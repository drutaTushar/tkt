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

const [, , cmd, ...args] = process.argv;

const HELP = `
tkt — project ticket system

Commands:
  init                          Initialize .tickets/ in current repo
  new <type> [--interactive]    File a ticket (opens yad form)
  new <type> --json             Read JSON from stdin (pipe from bug-yad.sh)
  new <type> --title "..." --severity Major --component Auth ...
  list [filters]                List tickets (--status --severity --priority --component --type --assignee)
  show <ID>                     Print full ticket
  update <ID> --field value     Update mutable fields
  comment <ID> <text>           Add a comment
  sync                          Rebuild SQLite from .md files
  query <sql>                   Raw SQL against tickets.db
  report --template <name>      Generate markdown report (summary|weekly|component)
  config get <field> [--yad]    Print config values
  config validate               Check all tickets against config
  config dump                   Dump full config as JSON
  schema                        Print DB schema + valid values (for AI agents)
`;

switch (cmd) {
  case "init":    cmdInit(process.cwd()); break;
  case "new":     await cmdNew(args); break;
  case "list":    cmdList(args); break;
  case "show":    cmdShow(args); break;
  case "update":  cmdUpdate(args); break;
  case "comment": cmdComment(args); break;
  case "sync":    cmdSync(); break;
  case "query":   cmdQuery(args); break;
  case "report":  cmdReport(args); break;
  case "config":  cmdConfig(args); break;
  case "schema":  cmdSchema(); break;
  default:        console.log(HELP); break;
}
