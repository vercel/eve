#!/bin/bash
set -euo pipefail

export STARTING_POINT="empty"
export PROJECT_DIRECTORY="atlas"
exec bash /tmp/eve-task-setup/_shared/bootstrap.sh
