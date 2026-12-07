#!/bin/sh
# Install a dispatcher so each worktree runs its own versioned pre-push hook.
set -e

cd "$(git rev-parse --show-toplevel)"
HOOKS_DIR=$(git rev-parse --git-path hooks)
mkdir -p "$HOOKS_DIR"
cat > "$HOOKS_DIR/pre-push" <<'HOOK'
#!/bin/sh
set -e
cd "$(git rev-parse --show-toplevel)"
if [ -f .githooks/pre-push ]; then
    exec sh .githooks/pre-push "$@"
fi
if command -v git-lfs >/dev/null 2>&1; then
    exec git lfs pre-push "$@"
fi
HOOK
chmod +x "$HOOKS_DIR/pre-push"
echo "Installed the versioned pre-push dispatcher at $HOOKS_DIR/pre-push"
