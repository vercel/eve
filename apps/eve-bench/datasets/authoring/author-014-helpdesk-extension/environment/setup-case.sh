#!/bin/bash
set -euo pipefail
mkdir -p packages/helpdesk
cp -R /tmp/eve-task-setup/helpdesk/. packages/helpdesk/
node -e '
  const fs = require("node:fs");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  pkg.workspaces = ["packages/helpdesk"];
  pkg.dependencies = { ...pkg.dependencies, "@northwind/helpdesk": "^1.4.0" };
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
'
printf 'HELPDESK_TOKEN=local-helpdesk-token\n' > .env.local
npm install --no-audit --no-fund
npm run build --workspace @northwind/helpdesk
