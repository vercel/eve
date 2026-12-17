import type { SandboxSession } from "eve/sandbox";

import { commandFailureDetail } from "./command-failure.ts";
import {
  GH_SIGNED_COMMIT_SOURCE,
  GH_SIGNED_PUSH_SOURCE,
  GIT_SIGNED_SHIM_SOURCE,
  ghWrapperSource,
  toolingPaths,
  vercelWrapperSource,
} from "./tooling.ts";

type ToolingSandbox = Pick<SandboxSession, "resolvePath" | "run" | "writeTextFile">;

const MIN_GH_VERSION = [2, 82, 1] as const;
const GH_VERSION = "2.106.0";
const GH_SHA256_AMD64 = "a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033";
const GH_SHA256_ARM64 = "5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67";

/** Install CLI wrappers and signed commits. */
export async function installCodeTooling(
  sandbox: ToolingSandbox,
  options: { readonly vercel?: boolean } = {},
): Promise<void> {
  const paths = toolingPaths(sandbox);
  await Promise.all([
    sandbox.writeTextFile({ path: paths.ghWrapper, content: ghWrapperSource(sandbox) }),
    sandbox.writeTextFile({ path: paths.signedCommit, content: GH_SIGNED_COMMIT_SOURCE }),
    sandbox.writeTextFile({ path: paths.signedPush, content: GH_SIGNED_PUSH_SOURCE }),
    sandbox.writeTextFile({ path: paths.gitSignedShim, content: GIT_SIGNED_SHIM_SOURCE }),
    ...(options.vercel === true
      ? [
          sandbox.writeTextFile({
            path: paths.vercelWrapper,
            content: vercelWrapperSource(sandbox),
          }),
        ]
      : []),
  ]);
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
  const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
  const [minMajor, minMinor, minPatch] = MIN_GH_VERSION;
  const ghVersionCheck = `[ -x /usr/bin/gh ] && /usr/bin/gh --version 2>/dev/null | awk 'NR==1 && $1=="gh" && $2=="version" && $3 ~ /^[0-9]+\\.[0-9]+\\.[0-9]+$/ { split($3, v, "."); ok = v[1]+0 > ${minMajor} || (v[1]+0 == ${minMajor} && (v[2]+0 > ${minMinor} || (v[2]+0 == ${minMinor} && v[3]+0 >= ${minPatch}))) } END { exit !ok }'`;
  return [
    "set -e",
    `mkdir -p ${quote(paths.root)}`,
    'if [ "$(id -u)" = 0 ]; then SUDO=; else SUDO="sudo -n"; fi',
    'INSTALL="$SUDO install"',
    `if ! { ${ghVersionCheck}; }; then`,
    `  for t in curl tar sha256sum \${SUDO:+sudo}; do command -v "$t" >/dev/null 2>&1 || { echo "eve-code needs $t to install gh ${GH_VERSION}" >&2; exit 1; }; done`,
    '  case "$(uname -m)" in',
    `    x86_64|amd64) GH_ARCH=amd64; GH_SHA256=${quote(GH_SHA256_AMD64)} ;;`,
    `    aarch64|arm64) GH_ARCH=arm64; GH_SHA256=${quote(GH_SHA256_ARM64)} ;;`,
    '    *) echo "eve-code: unsupported architecture for gh: $(uname -m)" >&2; exit 1 ;;',
    "  esac",
    `  GH_DIR="gh_${GH_VERSION}_linux_\${GH_ARCH}"`,
    '  GH_TMP="$(mktemp -d)"',
    `  trap 'rm -rf "$GH_TMP"' EXIT`,
    `  curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/\${GH_DIR}.tar.gz" -o "$GH_TMP/gh.tar.gz"`,
    '  echo "${GH_SHA256}  $GH_TMP/gh.tar.gz" | sha256sum -c - >/dev/null',
    '  tar -xzf "$GH_TMP/gh.tar.gz" -C "$GH_TMP" "${GH_DIR}/bin/gh"',
    '  $INSTALL -m 755 "$GH_TMP/${GH_DIR}/bin/gh" /usr/bin/gh',
    "fi",
    `chmod 755 ${quote(paths.ghWrapper)} ${quote(paths.signedCommit)} ${quote(paths.signedPush)} ${quote(paths.gitSignedShim)}`,
    `$INSTALL -d -o root -g root -m 755 ${quote(paths.trustedRoot)}`,
    `$INSTALL -d -o root -g root -m 755 ${quote(paths.trustedGitSignedDir)}`,
    `$INSTALL -m 755 /usr/bin/gh ${quote(paths.ghReal)}`,
    `$INSTALL -m 755 ${quote(paths.signedCommit)} ${quote(paths.trustedSignedCommit)}`,
    `$INSTALL -m 755 ${quote(paths.signedPush)} ${quote(paths.trustedSignedPush)}`,
    `$INSTALL -m 755 ${quote(paths.gitSignedShim)} ${quote(paths.trustedGitSignedShim)}`,
    `$INSTALL -m 755 ${quote(paths.ghWrapper)} /usr/local/bin/gh`,
    `$INSTALL -m 755 ${quote(paths.trustedSignedCommit)} /usr/local/bin/gh-signed-commit`,
    ...(vercel
      ? [
          "$SUDO npm install -g vercel@latest",
          `$INSTALL -m 755 ${quote(paths.vercelWrapper)} /usr/local/bin/vercel`,
          `$INSTALL -m 755 ${quote(paths.vercelWrapper)} /usr/local/bin/vc`,
        ]
      : []),
  ].join("\n");
}

export {
  authenticateGitHub,
  authenticateVercel,
  type BrokeredCredentialOptions,
} from "./credentials.ts";
