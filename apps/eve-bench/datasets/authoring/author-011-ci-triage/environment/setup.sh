#!/bin/bash
set -euo pipefail

export STARTING_POINT="empty"
export PROJECT_DIRECTORY="mender"
export SKIP_SANDBOX_PREWARM=1
exec bash /tmp/eve-task-setup/_shared/bootstrap.sh
