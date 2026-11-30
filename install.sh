#!/usr/bin/env bash
set -euo pipefail

repo="https://github.com/finn1262/AgentKaban.git"
invocation_dir="$(pwd)"
target="${AGENTKABAN_HOME:-$HOME/.local/share/agentkaban}"
uninstall=0
no_build=0
no_rune=0
project=""

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Clones or updates AgentKaban, installs dependencies, builds the GUI, and
registers the plugin with OpenCode.

Options:
  --project <dir>   install into <dir>/opencode.json(c) instead of globally
  --uninstall       remove the AgentKaban plugin entry
  --no-build        skip npm install and npm run build
  --no-rune         skip installing the native OpenCode (Rune) panel
  -h, --help        show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      shift
      if [[ $# -eq 0 || -z "$1" ]]; then
        echo "error: --project needs a directory" >&2
        exit 1
      fi
      project="$1"
      ;;
    --project=*)
      project="${1#--project=}"
      if [[ -z "$project" ]]; then
        echo "error: --project needs a directory" >&2
        exit 1
      fi
      ;;
    --uninstall)
      uninstall=1
      ;;
    --no-build)
      no_build=1
      ;;
    --no-rune)
      no_rune=1
      ;;
    --global)
      project=""
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

if [[ -n "$project" && "$project" != /* ]]; then
  project="$invocation_dir/$project"
fi

for command in git node npm; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "error: $command is required but was not found on PATH" >&2
    exit 1
  fi
done

local_dir=""
script_path="${BASH_SOURCE[0]:-}"
if [[ -n "$script_path" && -f "$script_path" ]]; then
  local_dir="$(cd "$(dirname "$script_path")" && pwd)"
fi

if [[ -n "$local_dir" && -f "$local_dir/package.json" ]]; then
  target="$local_dir"
elif [[ -d "$target/.git" ]]; then
  echo "Updating AgentKaban in $target ..."
  git -C "$target" pull --ff-only
else
  echo "Cloning AgentKaban into $target ..."
  mkdir -p "$(dirname "$target")"
  git clone --depth 1 "$repo" "$target"
fi

cd "$target"

if [[ "$uninstall" -eq 0 && "$no_build" -eq 0 ]]; then
  if [[ ! -d node_modules ]]; then
    echo "Installing dependencies ..."
    npm install --no-audit --no-fund
  fi
  if [[ ! -f dist/gui-experimental.cjs ]]; then
    echo "Building the AgentKaban GUI bundle ..."
    npm run build
  fi
fi

install_args=(scripts/install.mjs)
if [[ "$uninstall" -eq 1 ]]; then
  install_args+=(--uninstall --no-build)
elif [[ "$no_build" -eq 1 ]]; then
  install_args+=(--no-build)
fi
if [[ "$no_rune" -eq 1 ]]; then
  install_args+=(--no-rune)
fi
if [[ -n "$project" ]]; then
  install_args+=(--project "$project")
fi

node "${install_args[@]}"
