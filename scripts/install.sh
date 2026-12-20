#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
config="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
themes="$config/themes"
plugin="$config/plugins/claude-style-ui"

activate=false
context_menu=false
diff_review=false

for arg in "$@"; do
  case "$arg" in
    --activate) activate=true ;;
    --context-menu) context_menu=true ;;
    --diff-review) diff_review=true ;;
    -h|--help)
      echo "usage: install.sh [--activate] [--context-menu] [--diff-review]"
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 1 ;;
  esac
done

mkdir -p "$themes" "$plugin/src"
cp "$root/themes/claude-style.json" "$themes/claude-style.json"
cp "$root/tui.ts" "$plugin/tui.ts"
cp "$root/src/tui.tsx" "$plugin/src/tui.tsx"
cp "$root/index.ts" "$plugin/index.ts"
cp "$root/src/server.ts" "$plugin/src/server.ts"
cp "$root/src/task-store.ts" "$plugin/src/task-store.ts"

echo "Installed theme:  $themes/claude-style.json"
echo "Installed plugin: $plugin"

if $activate; then
  cli="$config/cli.json"
  if command -v jq >/dev/null 2>&1; then
    if [ -f "$cli" ]; then
      cp "$cli" "$cli.bak-$(date +%Y%m%d-%H%M%S)"
    else
      echo '{}' > "$cli"
    fi
    tmp="$cli.tmp.$$"
    jq '.theme = {name: "claude-style", mode: "dark"} | .diffs = ((.diffs // {}) | .source //= "turn") | .keybinds = ((.keybinds // {}) | .["claude-style.diff.open"] //= "ctrl+shift+o" | .["session.sidebar.toggle"] //= ["<leader>b", "ctrl+shift+b"]) | .plugins = ((.plugins // []) | if index("-opencode.sidebar.context") then . else . + ["-opencode.sidebar.context"] end)' "$cli" > "$tmp"
    mv "$tmp" "$cli"
    echo "Selected theme in $cli"
  else
    echo "jq not found. Add this to $cli yourself:"
    echo '  "theme": { "name": "claude-style", "mode": "dark" }'
    echo '  "diffs": { "source": "turn" }'
    echo '  "keybinds": { "claude-style.diff.open": "ctrl+shift+o", "session.sidebar.toggle": ["<leader>b", "ctrl+shift+b"] }'
    echo '  "plugins": ["-opencode.sidebar.context"]'
  fi
fi

if $context_menu; then
  case "$(uname -s)" in
    Linux)
      mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications" "$HOME/.local/share/nautilus/scripts"
      install -m 755 "$root/os/linux/opencode-here" "$HOME/.local/bin/opencode-here"
      install -m 644 "$root/os/linux/opencode.desktop" "$HOME/.local/share/applications/opencode.desktop"
      install -m 755 "$root/os/linux/nautilus-opencode" "$HOME/.local/share/nautilus/scripts/Open in OpenCode"
      if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$HOME/.local/share/applications" || true
      fi
      echo "Installed Linux folder launcher, .desktop entry, and Nautilus script."
      ;;
    Darwin)
      chmod +x "$root/os/macos/opencode-here.sh" "$root/os/macos/automator-quick-action.zsh"
      echo "macOS needs one manual step: create an Automator Quick Action and paste"
      echo "$root/os/macos/automator-quick-action.zsh. See the README."
      ;;
    *)
      echo "Unsupported OS for the context-menu installer."
      ;;
  esac
fi

if $diff_review; then
  if [ -d "$root/vendor/opencode-diff-review" ]; then
    mkdir -p "$config/plugins/opencode-diff-review"
    cp -R "$root/vendor/opencode-diff-review/." "$config/plugins/opencode-diff-review/"
    echo "Installed opencode-diff-review: $config/plugins/opencode-diff-review"
  elif command -v opencode >/dev/null 2>&1; then
    opencode plugin add opencode-diff-review
  else
    echo "opencode is not on PATH; install opencode-diff-review manually." >&2
  fi
fi

echo
echo "Theme: claude-style (dark). Review changes: Ctrl+Shift+O (built-in viewer when session.diff() has data)."
echo "Sidebar: opens by default; toggle with Ctrl+Shift+B or Ctrl+X B."
echo "Context: host Context block disabled (--activate); sidebar footer shows only Review changes."
