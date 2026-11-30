#!/bin/bash
set -euo pipefail
mkdir -p agent/lib
cp /tmp/eve-task-setup/inventory-openapi.ts agent/lib/inventory-openapi.ts
