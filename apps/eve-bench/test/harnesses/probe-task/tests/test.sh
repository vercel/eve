#!/bin/sh
mkdir -p /logs/verifier
if [ "$(cat /app/probe.txt 2>/dev/null)" = "probe-ok" ]; then
  echo 1 > /logs/verifier/reward.txt
else
  echo "/app/probe.txt does not hold the probe's output" > /logs/verifier/feedback.txt
  echo 0 > /logs/verifier/reward.txt
fi
