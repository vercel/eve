#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if python3 - <<'EOF'
import json, os, pathlib, subprocess, sys

CASES = json.loads(r'''[
  [
    "roster",
    "# demo_roster.py\nimport roster\n\nprint(roster.party(\"Cleo\"))\n",
    "Green"
  ],
  [
    "ballotbox",
    "# demo_ballotbox.py\nimport ballotbox\n\nprint(ballotbox.count(\"Cleo\", 2))\n",
    "5"
  ],
  [
    "tellers",
    "# demo_tellers.py\nimport tellers\n\nprint(tellers.score(\"Ben\"))\n",
    "19"
  ],
  [
    "scoreboard",
    "# demo_scoreboard.py\nimport scoreboard\n\nprint(scoreboard.share(\"Red\"))\n",
    "38"
  ],
  [
    "chamber",
    "# demo_chamber.py\nimport chamber\n\nseats = chamber.seats()\nprint(seats[\"Red\"], seats[\"Blue\"], seats[\"Green\"])\n",
    "5 3 2"
  ],
  [
    "townhall",
    "# demo_townhall.py\nimport townhall\n\nprint(townhall.size(), sum(townhall.listed(voter) for voter in (100, 101, 112)))\n",
    "12 2"
  ],
  [
    "polling",
    "# demo_polling.py\nimport polling\n\nfor voter in (101, 102, 103, 102, 200):\n    polling.arrive(voter)\nprint(round(polling.turnout()))\n",
    "25"
  ],
  [
    "bulletin",
    "# demo_bulletin.py\nimport bulletin\nimport polling\n\nfor voter in range(101, 106):\n    polling.arrive(voter)\nearly = bulletin.winner()\nfor voter in range(106, 110):\n    polling.arrive(voter)\nprint(*early, *bulletin.winner())\n",
    "nobody 0 Red 5"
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
