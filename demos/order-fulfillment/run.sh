#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
mode="${1:-simulator}"
case "$mode" in
  simulator|candidate|valkey) ;;
  *) echo 'Usage: sh run.sh [simulator|candidate|valkey]' >&2; exit 2 ;;
esac
if [ "$mode" = candidate ] && [ ! -f dependency.mjs ]; then
  echo 'Missing dependency.mjs. Follow instructions.md to implement the TCP Streams dependency.' >&2
  exit 2
fi
node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$node_major" -lt 24 ]; then
  echo 'This demo requires Node.js 24 or newer (built-in node:sqlite).' >&2
  exit 2
fi
exec node --disable-warning=ExperimentalWarning scenario.mjs "$mode"
