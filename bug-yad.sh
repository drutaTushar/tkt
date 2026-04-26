#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TKT="$SCRIPT_DIR/bin/tkt"

# Load config-driven values for the form
COMPONENTS=$("$TKT" config get components --yad)
SEVERITIES=$("$TKT" config get severities --yad)
PRIORITIES=$("$TKT" config get priorities --yad)
TYPES=$("$TKT" config get types --yad)
ENVS=$("$TKT" config get environments --yad)

DESC_DEFAULT=$'## Steps to reproduce\n1.\n\n## Expected\n\n## Actual\n'

eval "set -- $(yad --form \
  --title="New Bug Ticket" \
  --text="Fill in the bug details" \
  --width=640 --height=720 \
  --quoted-output \
  --separator=" " \
  --date-format="%Y-%m-%d" \
  --field="Title"                     "" \
  --field="Reporter"                  "$USER" \
  --field="Component:CB"              "$COMPONENTS" \
  --field="Severity:CB"               "$SEVERITIES" \
  --field="Priority:CB"               "$PRIORITIES" \
  --field="Type:CB"                   "$TYPES" \
  --field="Environment:CB"            "$ENVS" \
  --field="Affected version"          "" \
  --field="Date observed:DT"          "$(date +%Y-%m-%d)" \
  --field="Assignee"                  "" \
  --field="Labels (comma-separated)"  "" \
  --field="Reproducible:CHK"          "TRUE" \
  --field="Repro rate %:NUM"          "100!0..100!5" \
  --field="Screenshot:FL"             "" \
  --field="Log file:FL"              "" \
  --field="Description:TXT"           "$DESC_DEFAULT")" \
  || { echo cancelled >&2; exit 1; }

title=$1 reporter=$2 component=$3 severity=$4 priority=$5
type=$6 env=$7 version=$8 date_obs=$9 assignee=${10} labels=${11}
reproducible=${12} repro_rate=${13} screenshot=${14} logfile=${15}
description=${16}

jq -n \
  --arg title "$title" --arg reporter "$reporter" \
  --arg component "$component" --arg severity "$severity" \
  --arg priority "$priority" --arg type "$type" \
  --arg env "$env" --arg version "$version" \
  --arg date "$date_obs" --arg assignee "$assignee" \
  --arg labels "$labels" \
  --argjson reproducible "$([[ $reproducible == TRUE ]] && echo true || echo false)" \
  --arg repro_rate "$repro_rate" \
  --arg screenshot "$screenshot" --arg logfile "$logfile" \
  --arg description "$description" \
  '{title:$title, reporter:$reporter, component:$component,
    severity:$severity, priority:$priority, type:$type,
    environment:$env, affected_version:$version,
    date_observed:$date, assignee:$assignee,
    labels: ($labels | split(",") | map(gsub("^\\s+|\\s+$";"")) | map(select(length>0))),
    reproducible: $reproducible,
    repro_rate: ($repro_rate | tonumber),
    screenshot: $screenshot, logfile: $logfile,
    description: $description}' \
| "$TKT" new bug --json