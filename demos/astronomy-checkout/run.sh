#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -d node_modules/@grpc/grpc-js ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
exec node verify.mjs "${1:-reference/payment.mjs}"
