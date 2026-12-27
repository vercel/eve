#!/bin/bash
set -euo pipefail

python3 - <<'EOF'
import pathlib

p = pathlib.Path("/app/programs/starter/src/lib.rs")
code = p.read_text(encoding="utf-8")
old = "const FEE_NUMERATOR: u128 = 950;\nconst FEE_DENOMINATOR: u128 = 1000;"
new = "const FEE_NUMERATOR: u128 = 9975;\nconst FEE_DENOMINATOR: u128 = 10000;"
assert old in code, "expected fee constants not found in starter/src/lib.rs"
p.write_text(code.replace(old, new, 1), encoding="utf-8")
EOF
