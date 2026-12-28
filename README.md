<img src="web/icon.svg" alt="tkt" width="64" height="64">

# tkt

A ticket system that lives in your git repository. Every action on a ticket (filing it, changing a field, commenting, claiming it) is a small immutable text file committed next to the code it describes, so tickets branch, merge and travel with the code, and their history is readable in `git log`. On one machine, every command sees the live state across all worktrees and unmerged branches, so several people and AI agents can work at once without losing each other's changes.

- Command line: `bin/tkt` (`tkt help` lists every command; every command takes `--json`).
- Workstreams and journals: `tkt record`, `tkt ws`, `tkt journal` keep the working context of a larger story (its state, tickets and a numbered journal) in the repository, written by agents as they work.
- Web interface: `tkt serve` (board, list, ticket, report and workstream pages; 127.0.0.1 only, for use behind an authenticating proxy).
- Claude Code skill: `tkt init` installs `.claude/skills/tkt/`, which teaches Claude the tool, its rules and its gotchas (your workflow stays yours).

## Install in your repository

```bash
unzip tkt-installer.zip -d tkt-installer
cd your-project && bash /path/to/tkt-installer/install.sh
```

Then edit `.tickets/config.yml` (components, team, labels, workflow) and commit it. After upgrading tkt (or from tkt v1): `bin/tkt migrate`.

## Build from source

```bash
bun install
bun run build              # bin/tkt (web UI embedded)
bun test
bash build-installer.sh    # tkt-installer.zip
```

## Docs

- [User guide](docs/user-guide.md): install, daily use, concurrency, git workflow, web interface, reports, pins, workstreams, config
- [Limitations](docs/limitations.md): everything tkt does not do, and what to do instead
- [Factory contract](docs/factory-contract.md): the rules and guarantees for running many agents on tkt
- [Developer guide](docs/developer-guide.md): architecture and how to change tkt
- [v2 spec](docs/tkt-v2-spec.md), [ledger design](docs/ledger-design.md) and [workstreams design](docs/workstreams-design.md): the design and its reasoning
- [Objectives](objectives.md): the original goals of the project
