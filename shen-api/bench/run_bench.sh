#!/usr/bin/env bash
# shen-api/bench/run_bench.sh — Reproducible bare-metal benchmark harness
# Runs identical HTTP/1.1 workloads against any target URL (Shen Two-Tier,
# Shen Edge-Only, Shen Core-Only, Rust Axum, Go Chi, Common Lisp Woo,
# Elixir Bandit, Node.js Fastify, or Python FastAPI).
#
# Usage:
#   TARGET_URL=http://127.0.0.1:3000 JWT_TOKEN=... ./shen-api/bench/run_bench.sh

set -euo pipefail

TARGET_URL="${TARGET_URL:-http://127.0.0.1:3000}"
DURATION="${DURATION:-15s}"
THREADS="${THREADS:-4}"
CONNECTIONS="${CONNECTIONS:-128}"
JWT_TOKEN="${JWT_TOKEN:-}"

if ! command -v wrk >/dev/null 2>&1; then
  echo "Error: wrk is required for bare-metal runs (apt install wrk / brew install wrk)."
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/valid_write.lua" <<EOF
wrk.method = "POST"
wrk.headers["Content-Type"] = "application/json"
wrk.headers["Authorization"] = "Bearer ${JWT_TOKEN}"
wrk.body = '{"sku":"NVME-GEN5-8TB","quantity":50,"priority":"standard"}'
EOF

cat > "$TMP_DIR/hostile_mix.lua" <<EOF
local counter = 0
function request()
  counter = counter + 1
  local mod = counter % 10
  if mod < 4 then
    -- 40% invalid JWT signature (should be dropped at Tier 1 Edge)
    return wrk.format("POST", "/v1/orders", {
      ["Content-Type"] = "application/json",
      ["Authorization"] = "Bearer invalid.jwt.signature"
    }, '{"sku":"NVME-GEN5-8TB","quantity":50}')
  elseif mod < 7 then
    -- 30% malformed/invalid schema payload (should be dropped at Edge validate_body)
    return wrk.format("POST", "/v1/orders", {
      ["Content-Type"] = "application/json",
      ["Authorization"] = "Bearer ${JWT_TOKEN}"
    }, '{"sku":"AB","quantity":99999}')
  else
    -- 30% clean authorized write
    return wrk.format("POST", "/v1/orders", {
      ["Content-Type"] = "application/json",
      ["Authorization"] = "Bearer ${JWT_TOKEN}"
    }, '{"sku":"NVME-GEN5-8TB","quantity":50,"priority":"standard"}')
  end
end
EOF

cat > "$TMP_DIR/policy_heavy.lua" <<EOF
local counter = 0
function request()
  counter = counter + 1
  local qty = (counter % 2 == 0) and 250 or 50
  local prio = (counter % 2 == 0) and "rush" or "standard"
  return wrk.format("POST", "/v1/orders", {
    ["Content-Type"] = "application/json",
    ["Authorization"] = "Bearer ${JWT_TOKEN}"
  }, string.format('{"sku":"FPGA-ALVEO-U250","quantity":%d,"priority":"%s"}', qty, prio))
end
EOF

echo "=== Target: $TARGET_URL | Threads: $THREADS | Conns: $CONNECTIONS | Duration: $DURATION ==="
echo ""
echo "--- Workload 1: Clean Valid Write (JWT + Schema + Policy + SQLite WAL) ---"
wrk -t"$THREADS" -c"$CONNECTIONS" -d"$DURATION" --latency -s "$TMP_DIR/valid_write.lua" "$TARGET_URL/v1/orders"

echo ""
echo "--- Workload 2: Hostile Mixed Traffic (70% Invalid JWT/Schema + 30% Valid) ---"
wrk -t"$THREADS" -c"$CONNECTIONS" -d"$DURATION" --latency -s "$TMP_DIR/hostile_mix.lua" "$TARGET_URL"

echo ""
echo "--- Workload 3: Policy-Heavy ABAC Mix (50% Rush Deny / 50% Standard Allow) ---"
wrk -t"$THREADS" -c"$CONNECTIONS" -d"$DURATION" --latency -s "$TMP_DIR/policy_heavy.lua" "$TARGET_URL"
