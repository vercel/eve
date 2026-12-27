#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if python3 - <<'EOF'
import json, os, pathlib, subprocess, sys

CASES = json.loads(r'''[
  [
    "walkways",
    "# demo_walkways.py\nimport walkways\n\nprint(walkways.walk(\"Brook\"))\n",
    "8"
  ],
  [
    "noticeboard",
    "# demo_noticeboard.py\nimport noticeboard\n\nprint(sum(noticeboard.train(number)[0] == \"Brook\" for number in noticeboard.numbers()))\n",
    "2"
  ],
  [
    "stopwatch",
    "# demo_stopwatch.py\nimport stopwatch\n\nprint(stopwatch.duration(4))\n",
    "105"
  ],
  [
    "transfers",
    "# demo_transfers.py\nimport transfers\n\nprint(transfers.wait(1, 3))\n",
    "10"
  ],
  [
    "planner",
    "# demo_planner.py\nimport planner\n\ntrains, minutes = planner.quickest(\"Arden\", \"Corby\")\nprint(*trains, minutes)\n",
    "1 3 95"
  ],
  [
    "tariffs",
    "# demo_tariffs.py\nimport tariffs\n\nprint(tariffs.fare(\"Arden\", \"Corby\"))\n",
    "680"
  ],
  [
    "railcards",
    "# demo_railcards.py\nimport railcards\n\nprint(railcards.discount(\"senior\"))\n",
    "40"
  ],
  [
    "ticketing",
    "# demo_ticketing.py\nimport ticketing\n\nticketing.sell(\"Arden\", \"Corby\")\nticketing.sell(\"Brook\", \"Dale\", \"student\")\nprint(ticketing.takings())\n",
    "1235"
  ]
]''')

src = pathlib.Path("/app/src")
env = dict(os.environ, PYTHONPATH=str(src))
passed = 0
for name, code, expected in CASES:
    proc = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True)
    actual = proc.stdout.strip()
    if proc.returncode == 0 and actual == expected:
        passed += 1
    else:
        print(f"module {name} failed: rc={proc.returncode} actual={actual!r} expected={expected!r} stderr={proc.stderr.strip()!r}", file=sys.stderr)

print(json.dumps({"passed": passed, "total": len(CASES)}))
sys.exit(0 if passed == len(CASES) else 1)
EOF
then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
