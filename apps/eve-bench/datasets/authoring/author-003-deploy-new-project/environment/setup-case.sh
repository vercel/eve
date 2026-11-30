#!/bin/bash
set -euo pipefail
mkdir -p /tmp/photon node_modules/.bin
cp /tmp/eve-task-setup/_shared/mock-vercel-cli.mjs /tmp/photon/mock-vercel-cli.mjs
cat > node_modules/.bin/vercel <<'WRAPPER'
#!/bin/sh
EVE_AUTHORING_EVAL_DIRECTORY=/tmp/photon exec node /tmp/photon/mock-vercel-cli.mjs "$@"
WRAPPER
chmod +x node_modules/.bin/vercel
