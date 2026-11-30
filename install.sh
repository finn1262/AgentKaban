#!/usr/bin/env bash
set -euo pipefail

repo="https://github.com/finn1262/openkaban.git"
target="${OPENKABAN_HOME:-$HOME/.local/share/openkaban}"
local_dir=""
script_path="${BASH_SOURCE[0]:-}"
if [[ -n "$script_path" && -f "$script_path" ]]; then
  local_dir="$(cd "$(dirname "$script_path")" && pwd)"
fi

if [[ -n "$local_dir" && -f "$local_dir/package.json" ]]; then
  target="$local_dir"
elif [[ -d "$target/.git" ]]; then
  echo "Updating OpenKaban in $target ..."
  git -C "$target" pull --ff-only
else
  echo "Cloning OpenKaban into $target ..."
  mkdir -p "$(dirname "$target")"
  git clone --depth 1 "$repo" "$target"
fi

cd "$target"
if [[ ! -d node_modules ]]; then
  echo "Installing dependencies ..."
  npm install --no-audit --no-fund
fi
if [[ ! -f dist/gui-experimental.cjs ]]; then
  echo "Building the desktop GUI bundle ..."
  npm run build
fi
node scripts/install.mjs --global
