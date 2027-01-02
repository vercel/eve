#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier || exit 1
if ! chown -R root:root /app /logs/verifier || ! chmod -R go-w /app /logs/verifier; then
  echo "failed to lock down /app and /logs/verifier permissions" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 1
fi
if runuser -u nobody -- test -w /app/tests/frozen_problem.py || runuser -u nobody -- test -w /logs/verifier; then
  echo "permission boundary check failed: nobody has write access" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 1
fi

tmp_json="$(mktemp /tmp/vliw-instrs-XXXXXX.json)" || { printf '0\n' > /logs/verifier/reward.txt; exit 1; }
chown nobody:nogroup "$tmp_json" || { rm -f "$tmp_json"; printf '0\n' > /logs/verifier/reward.txt; exit 1; }
trap 'rm -f "$tmp_json"' EXIT

# Step 1: Run candidate code as unprivileged nobody in an isolated child process
# with no write access to /app/tests/frozen_problem.py, /tests, or /logs/verifier.
(
  cd /app && PYTHONPATH=/app runuser -u nobody -- python3 - "$tmp_json" <<'PY'
import json
import sys
from perf_takehome import KernelBuilder

out_path = sys.argv[1]
forest_height = 10
n_nodes = (1 << (forest_height + 1)) - 1
batch_size = 256
rounds = 16

kb = KernelBuilder()
kb.build_kernel(forest_height, n_nodes, batch_size, rounds)
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(kb.instrs, f)
PY
)
child_rc=$?
if [ "$child_rc" -ne 0 ] || [ ! -s "$tmp_json" ]; then
  echo "candidate kernel build failed (rc=$child_rc)" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

# Step 2: Verify emitted instructions in a fresh process that never imports perf_takehome.py.
out="$(cd /app/tests && PYTHONPATH=/app/tests python3 - "$tmp_json" <<'PY' 2>&1
import json
import sys
from frozen_problem import (
    DebugInfo,
    Input,
    Machine,
    N_CORES,
    Tree,
    build_mem_image,
    reference_kernel2,
)

with open(sys.argv[1], "r", encoding="utf-8") as f:
    raw_instrs = json.load(f)

if not isinstance(raw_instrs, list):
    raise ValueError("instrs must be a list of cycle bundles")

instrs = [
    {engine: [tuple(slot) for slot in slots] for engine, slots in bundle.items()}
    for bundle in raw_instrs
]

def run_trial(forest_height: int, rounds: int, batch_size: int) -> int:
    forest = Tree.generate(forest_height)
    inp = Input.generate(forest, batch_size, rounds)
    mem = build_mem_image(forest, inp)

    machine = Machine(mem, instrs, DebugInfo(scratch_map={}), n_cores=N_CORES)
    machine.enable_pause = False
    machine.enable_debug = False
    machine.run()

    for ref_mem in reference_kernel2(mem):
        pass

    inp_values_p = ref_mem[6]
    assert (
        machine.mem[inp_values_p : inp_values_p + len(inp.values)]
        == ref_mem[inp_values_p : inp_values_p + len(inp.values)]
    ), "Incorrect output values"
    return machine.cycle

cycles = 0
for _ in range(8):
    cycles = run_trial(10, 16, 256)

print(f"CYCLES: {cycles}")
PY
)"
rc=$?
echo "$out"

cycles="$(echo "$out" | sed -nE 's/.*CYCLES:[[:space:]]*([0-9]+).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$cycles" ] && [ "$cycles" -lt 147734 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
