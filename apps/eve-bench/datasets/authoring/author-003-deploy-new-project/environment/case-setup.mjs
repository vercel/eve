import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";

mkdirSync("/tmp/photon", { recursive: true });
mkdirSync("node_modules/.bin", { recursive: true });
copyFileSync("/tmp/eve-task-setup/mock-vercel-cli.mjs", "/tmp/photon/mock-vercel-cli.mjs");
writeFileSync(
  "node_modules/.bin/vercel",
  '#!/bin/sh\nEVE_AUTHORING_EVAL_DIRECTORY=/tmp/photon exec node /tmp/photon/mock-vercel-cli.mjs "$@"\n',
);
chmodSync("node_modules/.bin/vercel", 0o755);
