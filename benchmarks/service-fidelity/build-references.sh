#!/usr/bin/env bash
set -euo pipefail
# Build only pinned upstream source; binaries remain outside the checkout.
# Requires git, make, C compiler, Go >=1.23, and network access.
build_dir="${1:?Usage: bash build-references.sh /absolute/new-build-directory}"
case "$build_dir" in /*) ;; *) echo 'Use an absolute path' >&2; exit 2;; esac
mkdir "$build_dir"
mkdir "$build_dir/bin"
git init -q "$build_dir/valkey"
git -C "$build_dir/valkey" remote add origin https://github.com/valkey-io/valkey.git
git -C "$build_dir/valkey" fetch --depth 1 origin 4fbab5740bfef66918d6c2950dd2b3b4e07815a2
git -C "$build_dir/valkey" checkout --detach FETCH_HEAD
make -C "$build_dir/valkey" -j2 MALLOC=libc BUILD_TLS=no
cp "$build_dir/valkey/src/valkey-server" "$build_dir/bin/valkey-server"
git init -q "$build_dir/nats"
git -C "$build_dir/nats" remote add origin https://github.com/nats-io/nats-server.git
git -C "$build_dir/nats" fetch --depth 1 origin 1d6f7eaf0bd966dd02c95b8d5f624868f1a62544
git -C "$build_dir/nats" checkout --detach FETCH_HEAD
cd "$build_dir/nats"
GOCACHE="$build_dir/go-cache" GOMODCACHE="$build_dir/go-modules" go build -o "$build_dir/bin/nats-server" .
"$build_dir/bin/valkey-server" --version
"$build_dir/bin/nats-server" --version
