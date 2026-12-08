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
#    .tickets/.gitignore, installs the git hooks (never overwrites foreign hooks)
#    and the Claude Code skill in .claude/skills/tkt (never overwrites a changed one)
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

# 4. Add bin/tkt to .gitignore (binary, not committed)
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
echo "  3. In Claude Code, ask about tickets: the tkt skill (.claude/skills/tkt) teaches Claude tkt"
echo "  4. ./bin/tkt serve                  web interface (127.0.0.1; prints its URL)"
echo "  5. ./bin/tkt report --template summary"
echo ""
echo "Upgrading from an earlier tkt? Run ./bin/tkt migrate --dry-run, then ./bin/tkt migrate:"
echo "it converts v1 tickets, updates the skill and replaces the old /tkt and /bug commands."
