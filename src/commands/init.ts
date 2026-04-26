import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";

export function cmdInit(root: string) {
  const ticketsDir = join(root, ".tickets");
  const configFile = join(ticketsDir, "config.yml");

  if (existsSync(configFile)) {
    console.error("Already initialized (.tickets/config.yml exists).");
    process.exit(1);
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
`
  );

  writeFileSync(join(ticketsDir, ".gitignore"), "tickets.db\ntickets.db-shm\ntickets.db-wal\n");
  writeFileSync(join(ticketsDir, ".counter"), "{}");

  console.log("Initialized .tickets/ — edit .tickets/config.yml to set your project values.");
}
