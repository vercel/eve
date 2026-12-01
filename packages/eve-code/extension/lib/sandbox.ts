import type { SandboxSession } from "eve/sandbox";

import { commandFailureDetail, shellQuote } from "./shell.ts";
import {
  GH_SIGNED_COMMIT_SOURCE,
  GH_SIGNED_COMMIT_VERSION,
  ghWrapperSource,
  toolingPaths,
  vercelWrapperSource,
} from "./tooling.ts";

export const CODE_TOOLING_REVALIDATION_KEY = `eve-code-tooling:4:${GH_SIGNED_COMMIT_VERSION}`;

/** Install CLI wrappers and signed commits. */
export async function installCodeTooling(
  sandbox: Pick<SandboxSession, "resolvePath" | "run" | "writeTextFile">,
  options: { readonly vercel?: boolean } = {},
): Promise<void> {
  const paths = toolingPaths(sandbox);
  const files: [string, string][] = [
    [paths.ghWrapper, ghWrapperSource(sandbox)],
    [paths.signedCommit, GH_SIGNED_COMMIT_SOURCE],
  ];
  if (options.vercel === true) files.push([paths.vercelWrapper, vercelWrapperSource(sandbox)]);
  await Promise.all(files.map(([path, content]) => sandbox.writeTextFile({ path, content })));
  const install = await sandbox.run({
    command: toolingInstallCommand(sandbox, options.vercel === true),
  });
  if (install.exitCode !== 0) {
    throw new Error(
      `eve-code tooling installation failed (exit ${install.exitCode}): ${commandFailureDetail(install)}`,
    );
  }
}

function toolingInstallCommand(
  sandbox: Pick<SandboxSession, "resolvePath">,
  vercel: boolean,
): string {
  const paths = toolingPaths(sandbox);
  return [
    "set -e",
    `mkdir -p ${shellQuote(paths.root)}`,
    "if ! command -v gh >/dev/null 2>&1; then",
    "  command -v apt-get >/dev/null 2>&1 || { echo 'eve-code requires gh or apt-get' >&2; exit 1; }",
    "  if [ \"$(id -u)\" = 0 ]; then APT=apt-get; else command -v sudo >/dev/null 2>&1 || { echo 'eve-code needs root or sudo to install gh' >&2; exit 1; }; APT='sudo -n apt-get'; fi",
    "  $APT update && $APT install -y gh",
    "fi",
    `chmod 755 ${shellQuote(paths.ghWrapper)} ${shellQuote(paths.signedCommit)}`,
    "if [ \"$(id -u)\" = 0 ]; then INSTALL=install; else INSTALL='sudo -n install'; fi",
    `$INSTALL -d -o root -g root -m 755 ${shellQuote(paths.trustedRoot)}`,
    `[ -x /usr/bin/gh ] || { echo 'eve-code requires gh at /usr/bin/gh' >&2; exit 1; }`,
    `$INSTALL -m 755 /usr/bin/gh ${shellQuote(paths.ghReal)}`,
    `$INSTALL -m 755 ${shellQuote(paths.signedCommit)} ${shellQuote(paths.trustedSignedCommit)}`,
    `$INSTALL -m 755 ${shellQuote(paths.ghWrapper)} /usr/local/bin/gh`,
    `$INSTALL -m 755 ${shellQuote(paths.trustedSignedCommit)} /usr/local/bin/gh-signed-commit`,
    ...(vercel
      ? [
          'if [ "$(id -u)" = 0 ]; then npm install -g vercel@latest; else sudo -n npm install -g vercel@latest; fi',
          `$INSTALL -m 755 ${shellQuote(paths.vercelWrapper)} /usr/local/bin/vercel`,
          `$INSTALL -m 755 ${shellQuote(paths.vercelWrapper)} /usr/local/bin/vc`,
        ]
      : []),
  ].join("\n");
}

export {
  authenticateGitHub,
  authenticateVercel,
  type BrokeredCredentialOptions,
} from "./credentials.ts";
