#!/usr/bin/env bash
# Template-Sandbox provisioning: install Docker once so the snapshot carries it.
#
# Runs as root in the template Sandbox before the snapshot is taken. Everything
# here is filesystem state and therefore survives into every trial Sandbox
# created from the snapshot. Per-boot runtime setup lives in boot-sandbox.sh.
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2
fi

# The Sandbox agent chdirs to /vercel/sandbox for SDK file operations (fs.writeFile),
# but a Sandbox created without a git source never gets that directory, and
# snapshot-restored Sandboxes then fail those calls with "chdir /vercel/sandbox:
# no such file or directory". Make sure it exists in the template.
mkdir -p /vercel/sandbox
chown "$(stat -c %u:%g /vercel)" /vercel/sandbox
