#!/bin/zsh
# Open Terminal in a folder and start OpenCode there.
set -euo pipefail

target=${1:-$PWD}
if [[ -d "$target" ]]; then
  dir="$target"
else
  dir="${target:h}"
fi

export OPENCODE_DIR="$dir"
osascript <<'APPLESCRIPT'
tell application "Terminal"
  activate
  set targetDir to system attribute "OPENCODE_DIR"
  do script "cd " & quoted form of targetDir & " && opencode"
end tell
APPLESCRIPT
