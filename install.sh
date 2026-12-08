#!/usr/bin/env bash
set -euo pipefail

INSTALLER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:-$(pwd)}"

echo "tkt installer"
echo "Target: $TARGET"
echo ""

# 1. Binary
mkdir -p "$TARGET/bin"
cp "$INSTALLER_DIR/tkt" "$TARGET/bin/tkt"
chmod +x "$TARGET/bin/tkt"
echo "  [ok] bin/tkt"

# 2. Init — idempotent: creates .tickets/config.yml if missing, updates
#    .tickets/.gitignore and installs the git hooks (never overwrites foreign hooks)
cd "$TARGET"
./bin/tkt init || echo "  [warn] tkt init failed (v1 tickets? run ./bin/tkt migrate, then ./bin/tkt init)"

# 3. Templates — copy only files that don't already exist (preserve customizations)
mkdir -p ".tickets/templates"
new_templates=0
for f in "$INSTALLER_DIR/templates/"*; do
  dest=".tickets/templates/$(basename "$f")"
  if [[ ! -f "$dest" ]]; then
    cp "$f" "$dest"
    ((new_templates++)) || true
  fi
done
[[ $new_templates -gt 0 ]] && echo "  [ok] templates ($new_templates files)" \
                            || echo "  [skip] templates already present"

# 4. Claude Code skill commands
# Prefer global (~/.claude/commands/) — install locally only if neither skill exists there
GLOBAL_CMD="$HOME/.claude/commands"
LOCAL_CMD="$TARGET/.claude/commands"

if [[ -f "$GLOBAL_CMD/bug.md" && -f "$GLOBAL_CMD/tkt.md" ]]; then
  echo "  [skip] Claude commands already in $GLOBAL_CMD"
elif [[ -f "$LOCAL_CMD/bug.md" && -f "$LOCAL_CMD/tkt.md" ]]; then
  echo "  [skip] Claude commands already in .claude/commands/"
else
  mkdir -p "$LOCAL_CMD"
  cp "$INSTALLER_DIR/commands/bug.md" "$LOCAL_CMD/bug.md"
  cp "$INSTALLER_DIR/commands/tkt.md" "$LOCAL_CMD/tkt.md"
  echo "  [ok] .claude/commands/ (project-local)"
  echo "       Tip: move to ~/.claude/commands/ to share across all projects"
fi

# 5. Add bin/tkt to .gitignore (binary, not committed)
if git -C "$TARGET" rev-parse --git-dir &>/dev/null 2>&1; then
  GITIGNORE="$TARGET/.gitignore"
  if ! grep -qxF "bin/tkt" "$GITIGNORE" 2>/dev/null; then
    echo "bin/tkt" >> "$GITIGNORE"
    echo "  [ok] .gitignore — bin/tkt excluded"
  fi
fi

echo ""
echo "Done. Next steps:"
echo "  1. Edit .tickets/config.yml — set your project name, team, components and workflow; commit it"
echo "  2. ./bin/tkt new bug --title \"...\"   file a ticket from the command line"
echo "  3. /bug in Claude Code              file a ticket from the conversation"
echo "  4. ./bin/tkt serve                  web interface (127.0.0.1; prints its URL)"
echo "  5. ./bin/tkt report --template summary"
echo ""
echo "Upgrading from tkt v1? Run: ./bin/tkt migrate --dry-run, then ./bin/tkt migrate"
