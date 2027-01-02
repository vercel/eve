#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

out="$(cd /app && CARGO_NET_OFFLINE=true /app/target/release/prop-amm run programs/starter/src/lib.rs --bpf --simulations 100 2>&1)"
rc=$?
echo "$out"

edge="$(echo "$out" | sed -nE 's/.*[Aa]vg [Ee]dge:[[:space:]]*\+?(-?[0-9]+(\.[0-9]+)?).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$edge" ] && awk -v e="$edge" 'BEGIN { exit !(e > 180) }'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
