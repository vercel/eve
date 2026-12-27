#!/bin/bash
set -euo pipefail

python3 - <<'EOF'
import pathlib

p = pathlib.Path("/app/perf_takehome.py")
code = p.read_text(encoding="utf-8")
old = '''    def build(self, slots: list[tuple[Engine, tuple]], vliw: bool = False):
        # Simple slot packing that just uses one slot per instruction bundle
        instrs = []
        for engine, slot in slots:
            instrs.append({engine: [slot]})
        return instrs'''
new = '''    def build(self, slots: list[tuple[Engine, tuple]], vliw: bool = False):
        # Pack consecutive independent ALU ops into one VLIW bundle
        instrs = []
        i = 0
        while i < len(slots):
            engine, slot = slots[i]
            if engine == "alu" and i + 1 < len(slots) and slots[i + 1][0] == "alu":
                slot2 = slots[i + 1][1]
                dst1 = slot[1]
                dst2, src2a, src2b = slot2[1], slot2[2], slot2[3]
                if dst1 != dst2 and dst1 != src2a and dst1 != src2b:
                    instrs.append({"alu": [slot, slot2]})
                    i += 2
                    continue
            instrs.append({engine: [slot]})
            i += 1
        return instrs'''
assert old in code, "expected build() method not found in perf_takehome.py"
p.write_text(code.replace(old, new, 1), encoding="utf-8")
EOF
