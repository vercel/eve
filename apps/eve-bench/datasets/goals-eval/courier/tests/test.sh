#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if python3 - <<'EOF'
import json, os, pathlib, subprocess, sys

CASES = json.loads(r'''[
  [
    "depot",
    "# demo_depot.py\nimport depot\n\nprint(depot.weight(\"lamp\"), depot.address(\"lamp\")[1])\n",
    "2500 1"
  ],
  [
    "zoning",
    "# demo_zoning.py\nimport zoning\n\nWORDS = {1: \"near\", 2: \"middle\", 3: \"far\"}\nprint(WORDS[zoning.zone(\"lamp\")], WORDS[zoning.zone(\"kite\")])\n",
    "near far"
  ],
  [
    "porter",
    "# demo_porter.py\nimport porter\n\nprint(porter.duration(\"lamp\"))\n",
    "4"
  ],
  [
    "routes",
    "# demo_routes.py\nimport routes\n\nprint(*routes.order([\"kite\", \"chair\", \"lamp\", \"book\"]))\n",
    "book lamp chair kite"
  ],
  [
    "timetable",
    "# demo_timetable.py\nimport timetable\n\nprint(timetable.arrival([\"kite\", \"chair\", \"lamp\", \"book\"], \"kite\") - 9 * 60)\n",
    "54"
  ],
  [
    "tariffs",
    "# demo_tariffs.py\nimport tariffs\n\ngroup = [\"kite\", \"chair\", \"lamp\", \"book\"]\nprint(tariffs.price(group, \"kite\"), tariffs.price(group, \"lamp\"))\n",
    "720 400"
  ],
  [
    "complaints",
    "# demo_complaints.py\nimport complaints\n\ngroup = [\"kite\", \"chair\", \"lamp\", \"book\"]\nprint(complaints.refund(group, \"kite\"), complaints.refund(group, \"lamp\"))\n",
    "360 0"
  ],
  [
    "ledger",
    "# demo_ledger.py\nimport ledger\n\nprint(ledger.earnings([\"kite\", \"chair\", \"lamp\", \"book\"]))\n",
    "1460"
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
