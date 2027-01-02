#!/bin/bash
set -euo pipefail

cat <<'EOF' > /app/schedule.py
"""Reference pipelined VLIW schedule for toy-schedule (132 cycles for n_items=64)."""


def build_schedule(n_items: int) -> list[list[tuple]]:
    total = 2 * n_items + 6
    bundles: list[list[tuple]] = [[] for _ in range(total)]
    for i in range(n_items):
        r = i % 8
        bundles[2 * i].append(("LOAD", r, i))
        bundles[2 * i + 2].append(("MUL", r, r, 51))
        bundles[2 * i + 3].append(("ADD", r, r, 94))
        bundles[2 * i + 5].append(("STORE", i, r))
    while bundles and not bundles[-1]:
        bundles.pop()
    return bundles
EOF
