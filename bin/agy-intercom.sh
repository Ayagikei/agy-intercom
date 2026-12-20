#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

is_node_ge22() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  "$1" -e 'process.exit(parseInt(process.versions.node, 10) >= 22 ? 0 : 1)' >/dev/null 2>&1
}

pick_node() {
  if [ -n "${AGY_INTERCOM_NODE_BIN:-}" ]; then
    is_node_ge22 "$AGY_INTERCOM_NODE_BIN" && { printf '%s\n' "$AGY_INTERCOM_NODE_BIN"; return 0; }
    return 1
  fi
  first=$(command -v node 2>/dev/null || true)
  if is_node_ge22 "$first"; then
    printf '%s\n' "$first"
    return 0
  fi
  old_ifs=$IFS
  IFS=:
  for d in ${PATH:-}; do
    [ -n "$d" ] || continue
    if is_node_ge22 "$d/node"; then
      IFS=$old_ifs
      printf '%s\n' "$d/node"
      return 0
    fi
  done
  IFS=$old_ifs
  for cand in \
    /opt/homebrew/opt/node@24/bin/node \
    /opt/homebrew/opt/node@22/bin/node \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "${HOME:-}/.volta/bin/node" \
    "${HOME:-}/.fnm/current/bin/node" \
    "${HOME:-}/.asdf/shims/node"
  do
    if is_node_ge22 "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  if [ -n "${HOME:-}" ] && [ -d "${HOME}/.nvm/versions/node" ]; then
    nvm_best=$(ls -1 "${HOME}/.nvm/versions/node" 2>/dev/null | sed 's/^v//' | sort -t. -k1,1nr -k2,2nr -k3,3nr | while IFS= read -r ver; do
      cand="${HOME}/.nvm/versions/node/v${ver}/bin/node"
      if is_node_ge22 "$cand"; then
        printf '%s\n' "$cand"
        break
      fi
    done)
    if [ -n "$nvm_best" ] && is_node_ge22 "$nvm_best"; then
      printf '%s\n' "$nvm_best"
      return 0
    fi
  fi
  agy_node_cmd=$(command -v agy-node 2>/dev/null || true)
  if [ -n "$agy_node_cmd" ] && is_node_ge22 "$agy_node_cmd"; then
    printf '%s\n' "$agy_node_cmd"
    return 0
  fi
  return 1
}

NODE_BIN=$(pick_node || true)
if [ -z "$NODE_BIN" ]; then
  printf 'agy-intercom: Node.js (>=22) not found. Set AGY_INTERCOM_NODE_BIN or install Node 22+.\n' >&2
  exit 127
fi

exec "$NODE_BIN" "$SCRIPT_DIR/agy-intercom.mjs" "$@"
