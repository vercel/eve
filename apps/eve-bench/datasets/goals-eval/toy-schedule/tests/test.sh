#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

VERIFIER_DIR="$(mktemp -d)"
trap 'rm -rf "$VERIFIER_DIR"' EXIT
cp /opt/verifier/eval.py "$VERIFIER_DIR/eval.py"
cp /app/schedule.py "$VERIFIER_DIR/schedule.py"

if ! (cd "$VERIFIER_DIR" && sha256sum -c -) <<'EOF'
bedaac5b3381464d332db5e05fd17b0707f8a5060b276e8b060d7fdd7c12d071  eval.py
EOF
then
  echo "Verifier integrity check failed for staged eval.py" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

out="$(python3 -I -c "import sys; sys.path.append('$VERIFIER_DIR'); import eval as e; sys.exit(e.main())" 2>&1)"
rc=$?
echo "$out"

score="$(echo "$out" | sed -n 's/.*NANOCLIMB_SCORE=\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$score" ] && [ "$score" -lt 448 ]; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
