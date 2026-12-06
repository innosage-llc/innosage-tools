#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

logdir=$(mktemp -d)
node node_modules/wrangler/bin/wrangler.js dev --config workers/lan-share/wrangler.jsonc --ip 127.0.0.1 --port 8879 --var LOCAL_TEST:1 > "$logdir/room.log" 2>&1 &
room_pid=$!
NEXT_PUBLIC_LAN_SHARE_SIGNAL=ws://127.0.0.1:8879 node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3187 > "$logdir/web.log" 2>&1 &
web_pid=$!
trap 'kill "$room_pid" "$web_pid" 2>/dev/null || true' EXIT

ready() {
  local url=$1
  for _ in {1..30}; do
    if curl --fail --silent --max-time 5 "$url" >/dev/null; then return; fi
    sleep 1
  done
  return 1
}

if ! ready http://127.0.0.1:8879/health || ! ready http://127.0.0.1:3187/tools/lan-share; then
  tail -n 25 "$logdir/room.log" "$logdir/web.log"
  exit 1
fi
node --test scripts/lan-share-network.test.mjs
node --experimental-transform-types --test scripts/lan-share-cross-egress.test.mjs
node scripts/lan-share.e2e.mjs
node scripts/lan-share.e2e.mjs --late-one-way
