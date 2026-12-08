#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUN="${BUN_PATH:-$HOME/.local/share/reflex/bun/bin/bun}"
OUT="${OUT:-$SCRIPT_DIR/tkt-installer.zip}"

cd "$SCRIPT_DIR"

echo "Building tkt installer..."

# 1. Compile binary
echo "  Compiling bin/tkt..."
"$BUN" scripts/build-web.ts --force
"$BUN" build src/cli.ts --compile --outfile bin/tkt
echo "  [ok] bin/tkt ($(du -sh bin/tkt | cut -f1))"

# 2. Stage files
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

cp install.sh                          "$STAGE/install.sh"
cp bin/tkt                             "$STAGE/tkt"
mkdir -p "$STAGE/templates" "$STAGE/commands"
cp .tickets/templates/*.sql            "$STAGE/templates/"
cp .tickets/templates/*.md             "$STAGE/templates/"
cp .claude/commands/bug.md             "$STAGE/commands/"
cp .claude/commands/tkt.md             "$STAGE/commands/"

# 3. Zip
rm -f "$OUT"
(cd "$STAGE" && zip -q -r "$OUT" .)
echo "  [ok] tkt-installer.zip ($(du -sh "$OUT" | cut -f1))"

echo ""
echo "Contents:"
unzip -l "$OUT" | tail -n +4 | head -n -2 | awk '{print "  " $4}'

echo ""
echo "Install with:"
echo "  unzip tkt-installer.zip -d tkt-installer && bash tkt-installer/install.sh"
