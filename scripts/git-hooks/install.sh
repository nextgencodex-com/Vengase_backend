#!/bin/sh
set -e

# ── Install the pre-commit hook ──
# Run once per clone: sh scripts/git-hooks/install.sh
# The guard is copied into .git/hooks (instead of using core.hooksPath) so that
# a pulled commit can never change the code that runs on your machine.
cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git config --get core.hooksPath || true)" ]; then
  echo "core.hooksPath is set, so .git/hooks would be ignored. Unset it first." >&2
  exit 1
fi
hooks="$(git rev-parse --git-path hooks)"
mkdir -p "$hooks"
if [ -f "$hooks/pre-commit" ] && ! grep -q secret-guard "$hooks/pre-commit"; then
  echo "A different pre-commit hook already exists at $hooks/pre-commit. Not overwriting it." >&2
  exit 1
fi
cp scripts/git-hooks/secret-guard.pl "$hooks/secret-guard.pl"
cat > "$hooks/pre-commit" <<'HOOK'
#!/bin/sh
exec perl "$(git rev-parse --git-path hooks)/secret-guard.pl" --staged
HOOK
chmod +x "$hooks/pre-commit"
echo "secret-guard pre-commit hook installed."
