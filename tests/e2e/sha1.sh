#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

mkdir -p worker/.wrangler
scratch=$(mktemp -d worker/.wrangler/sha1-e2e.XXXXXX)
server_pid=
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Set E2E_BASE_URL to reuse an already-running local Wrangler server.
base_url=${E2E_BASE_URL:-http://127.0.0.1:8788}
if [[ -z "${E2E_BASE_URL:-}" ]]; then
  if curl --silent --max-time 1 "$base_url/" >/dev/null; then
    echo "Port 8788 is already in use; set E2E_BASE_URL to reuse a local server." >&2
    exit 1
  fi
  node worker/node_modules/wrangler/bin/wrangler.js dev \
    --config worker/wrangler.jsonc --local --ip 127.0.0.1 --port 8788 \
    --inspector-port 0 >"$scratch/wrangler.log" 2>&1 &
  server_pid=$!
  for ((attempt = 0; attempt < 60; attempt++)); do
    if curl --silent --max-time 1 "$base_url/" >/dev/null; then break; fi
    if ! kill -0 "$server_pid" 2>/dev/null; then
      cat "$scratch/wrangler.log" >&2
      exit 1
    fi
    sleep 0.5
  done
fi

dd if=/dev/urandom of="$scratch/input.bin" bs=1048576 count=12 2>/dev/null
expected=$(shasum -a 1 "$scratch/input.bin" | cut -d ' ' -f 1)
curl --fail-with-body --silent --show-error --max-time 60 \
  -H 'Content-Type: application/octet-stream' \
  --data-binary "@$scratch/input.bin" "$base_url/_diag/sha1" \
  -o "$scratch/response.json" || { cat "$scratch/wrangler.log" >&2 2>/dev/null || true; exit 1; }
node --input-type=module - "$scratch/response.json" "$expected" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const actual = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert.deepEqual(actual, { sha1: process.argv[3], bytes: 12 * 1024 * 1024 });
console.log(`PASS: ${actual.bytes} bytes, SHA-1 ${actual.sha1} matches shasum -a 1`);
JS
