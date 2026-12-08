import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { TktError } from "../errors";

export function cmdInit(root: string) {
  const ticketsDir = join(root, ".tickets");
  const configFile = join(ticketsDir, "config.yml");

  if (existsSync(configFile)) {
    throw new TktError("Already initialized (.tickets/config.yml exists).");
  }

  mkdirSync(join(ticketsDir, "templates"), { recursive: true });

  writeFileSync(
    configFile,
    `project:
  name: ${root.split("/").pop()}
  repo: owner/repo

team:
  - ${process.env.USER ?? "you"}

components:
  - Frontend
  - Backend
  - API
  - Auth
  - Database
  - Infra
  - Other

labels:
  - regression
  - performance
  - security
  - good-first-issue

environments:
  - Production
  - Staging
  - Dev
  - Local

severities:   [Blocker, Critical, Major, Minor, Trivial]
priorities:   [P0, P1, P2, P3]
types:        [Bug, Regression, Security, Performance, UX, Build, Feature, Task]
statuses:     [open, in-progress, review, closed, wontfix]

defaults:
  severity: Major
  priority: P2
  environment: Dev
  type: Bug

# How claims move tickets (tkt claim / release / list --ready).
workflow:
  claimable: [open]
  claimed: in-progress
  released: open
  done: [closed, wontfix]
  require_actor: false   # true: writes fail unless TKT_ACTOR is set (recommended for agent factories)
`
  );

  writeFileSync(join(ticketsDir, ".gitignore"), GITIGNORE);

  console.log("Initialized .tickets/ — edit .tickets/config.yml to set your project values.");
}

/** Never committed: the rendered view, the live store outside git, temp files. */
export const GITIGNORE = ".view/\n.live/\n*.tmp\n";
