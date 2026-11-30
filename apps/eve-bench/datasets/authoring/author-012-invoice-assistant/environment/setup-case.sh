#!/bin/bash
set -euo pipefail
mkdir -p tally
cp -R /tmp/eve-task-setup/tally/. tally/
node -e '
  const fs = require("node:fs");
  const evePkg = JSON.parse(
    fs.readFileSync("/usr/local/lib/eve-benchmark/node_modules/eve/package.json", "utf8"),
  );
  const rawAiPeer = evePkg.peerDependencies?.ai ?? "^7.0.172";
  const aiVersion = rawAiPeer.replace(/^[~^]/u, "");
  const pkg = {
    name: "tally",
    version: "0.1.0",
    private: true,
    scripts: {
      dev: "next dev",
      build: "next build",
      start: "next start",
      typecheck: "tsc --noEmit",
    },
    dependencies: {
      ai: aiVersion,
      eve: process.env.EVE_PACKAGE_SPEC,
      next: "16.3.8",
      react: "19.2.6",
      "react-dom": "19.2.6",
      zod: "4.6.7",
    },
    devDependencies: {
      "@types/node": "26.6.5",
      "@types/react": "19.2.15",
      "@types/react-dom": "19.2.3",
      typescript: "6.0.3",
    },
  };
  fs.writeFileSync("tally/package.json", JSON.stringify(pkg, null, 2) + "\n");
'
npm --prefix tally install --no-audit --no-fund
