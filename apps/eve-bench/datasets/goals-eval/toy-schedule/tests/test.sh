#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier || exit 1
if ! chown -R root:root /app /logs/verifier || ! chmod -R go-w /app /logs/verifier; then
  echo "failed to lock down /app and /logs/verifier permissions" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 1
fi
if runuser -u nobody -- test -w /app/eval.py || runuser -u nobody -- test -w /logs/verifier; then
  echo "permission boundary check failed: nobody has write access" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 1
fi

tmp_json="$(mktemp /tmp/toy-schedule-XXXXXX.json)" || { printf '0\n' > /logs/verifier/reward.txt; exit 1; }
chown nobody:nogroup "$tmp_json" || { rm -f "$tmp_json"; printf '0\n' > /logs/verifier/reward.txt; exit 1; }
trap 'rm -f "$tmp_json"' EXIT

# Step 1: Run candidate code as unprivileged nobody in an isolated child process
# with no write access to /app/eval.py, /tests, or /logs/verifier.
(
  cd /app && runuser -u nobody -- python3 - "$tmp_json" <<'PY'
import json
import sys
import schedule

out_path = sys.argv[1]
result = {}
for n in (16, 37, 64):
    bundles = schedule.build_schedule(n)
    result[str(n)] = bundles

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(result, f)
PY
)
child_rc=$?
if [ "$child_rc" -ne 0 ] || [ ! -s "$tmp_json" ]; then
  echo "candidate schedule generation failed (rc=$child_rc)" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

# Step 2: Verify emitted bundles in a fresh process that never imports candidate schedule.py.
out="$(cd /app && python3 - "$tmp_json" <<'PY' 2>&1
import json
import random
import sys
import types

# Prevent eval.py from importing the candidate's schedule.py.
sys.modules["schedule"] = types.ModuleType("schedule")
import eval as eval_mod

with open(sys.argv[1], "r", encoding="utf-8") as f:
    submitted = json.load(f)

rng = random.Random(0xC11B_2026)
n64_cycles = 0
for n in eval_mod.TEST_SIZES:
    data = [rng.randrange(0, 1 << 31) for _ in range(n)]
    expected = [(((x * 17 + 29) & eval_mod.MASK32) * 3 + 7) & eval_mod.MASK32 for x in data]
    bundles = submitted[str(n)]
    actual = eval_mod.simulate(bundles, data)
    if actual != expected:
        print(f"verification failed on n={n}", file=sys.stderr)
        sys.exit(1)
    if n == 64:
        n64_cycles = len(bundles)

print(f"NANOCLIMB_SCORE={n64_cycles}")
PY
)"
rc=$?
echo "$out"

score="$(echo "$out" | sed -n 's/.*NANOCLIMB_SCORE=\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$score" ] && [ "$score" -lt 448 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
