#!/usr/bin/env bash
set -euo pipefail

SEP=$'\x1f'

raw=$(zenity --forms \
  --title="New Bug Ticket" \
  --text="Fill in the bug details" \
  --separator="$SEP" \
  --add-entry="Title" \
  --add-entry="Reporter" \
  --add-combo="Component" \
    --combo-values="Frontend|Backend|API|Database|Infra|Mobile|Auth|Docs|Other" \
  --add-combo="Severity" \
    --combo-values="Blocker|Critical|Major|Minor|Trivial" \
  --add-combo="Priority" \
    --combo-values="P0|P1|P2|P3" \
  --add-combo="Type" \
    --combo-values="Bug|Regression|Security|Performance|UX|Build" \
  --add-combo="Environment" \
    --combo-values="Production|Staging|Dev|Local" \
  --add-entry="Affected version" \
  --add-calendar="Date observed" \
    --forms-date-format="%Y-%m-%d" \
  --add-entry="Assignee" \
  --add-entry="Labels (comma-separated)") || { echo "cancelled" >&2; exit 1; }

IFS="$SEP" read -r title reporter component severity priority type env version date_obs assignee labels <<< "$raw"

# Multi-line description — forms doesn't have a textarea, so pop a second dialog
description=$(zenity --text-info --editable \
  --title="Description / Repro" --width=640 --height=420 \
  --filename=<(cat <<'EOF'
## Steps to reproduce
1.
2.

## Expected

## Actual

## Logs
EOF
)) || description=""

jq -n \
  --arg title "$title" --arg reporter "$reporter" \
  --arg component "$component" --arg severity "$severity" \
  --arg priority "$priority" --arg type "$type" \
  --arg env "$env" --arg version "$version" \
  --arg date "$date_obs" --arg assignee "$assignee" \
  --arg labels "$labels" --arg description "$description" \
  '{title:$title, reporter:$reporter, component:$component,
    severity:$severity, priority:$priority, type:$type,
    environment:$env, affected_version:$version,
    date_observed:$date, assignee:$assignee,
    labels: ($labels | split(",") | map(gsub("^\\s+|\\s+$";""))),
    description:$description,
    created_at: (now | todate)}'