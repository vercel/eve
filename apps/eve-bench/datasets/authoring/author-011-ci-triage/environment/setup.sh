#!/bin/sh
exec node /tmp/eve-task-setup/_shared/bootstrap.mjs --empty --project-dir mender --skip-sandbox-prewarm
