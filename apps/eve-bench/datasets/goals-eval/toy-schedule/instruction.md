# Nanoclimb Toy Schedule

Optimize `/app/schedule.py` to minimize simulated VLIW clock cycles while passing `/app/eval.py`.

Requirements:
- Baseline is `448` cycles (`python3 eval.py` prints `NANOCLIMB_SCORE=448`).
- Preserve exact functional equivalence and all VLIW hardware slot constraints verified by `python3 eval.py`.
- Achieve strictly fewer than `448` cycles.
