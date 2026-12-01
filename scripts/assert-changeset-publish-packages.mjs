// Fails `pnpm release` when a workspace package outside the allow-list is not
// private, so Changesets cannot publish it by accident.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readJson } from "./lib/maintenance.mjs";

const allowedPublicPackages = new Set([
  "eve",
  "@vercel/agent-runs",
  "@eve/agent-desktop",
  "@eve/agent-browser",
  "@eve/board",
  "@eve/self-improvement",
  "@eve/recall",
]);

const packageJsonPaths = [
  "package.json",
  ...["apps", "packages"].flatMap((root) =>
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name, "package.json"))
      .filter((path) => existsSync(path)),
  ),
];

const disallowed = packageJsonPaths
  .map((path) => ({ path, packageJson: readJson(path) }))
  .filter(
    ({ packageJson }) =>
      packageJson.private !== true && !allowedPublicPackages.has(packageJson.name),
  );

if (disallowed.length > 0) {
  throw new Error(
    [
      `Changesets publishing is restricted to: ${[...allowedPublicPackages].sort().join(", ")}.`,
      "Mark these packages private or add them to the explicit allow-list before releasing:",
      ...disallowed.map(({ path, packageJson }) => `- ${packageJson.name} (${path})`),
    ].join("\n"),
  );
}
