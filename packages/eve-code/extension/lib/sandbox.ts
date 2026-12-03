import type { SandboxSession } from "eve/sandbox";

import { commandFailureDetail } from "./command-failure.ts";
import {
  GH_SIGNED_COMMIT_SOURCE,
  ghWrapperSource,
  toolingPaths,
  vercelWrapperSource,
} from "./tooling.ts";

type ToolingSandbox = Pick<SandboxSession, "resolvePath" | "run" | "writeTextFile">;

const MIN_GH_VERSION = [2, 82, 1] as const;

/** Install CLI wrappers and signed commits. */
export async function installCodeTooling(
  sandbox: ToolingSandbox,
  options: { readonly vercel?: boolean } = {},
): Promise<void> {
  const paths = toolingPaths(sandbox);
  await Promise.all([
    sandbox.writeTextFile({ path: paths.ghWrapper, content: ghWrapperSource(sandbox) }),
    sandbox.writeTextFile({ path: paths.signedCommit, content: GH_SIGNED_COMMIT_SOURCE }),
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
  const minGhVersion = MIN_GH_VERSION.join(".");
  return [
    "set -e",
    `mkdir -p ${quote(paths.root)}`,
    'if [ "$(id -u)" = 0 ]; then SUDO=; else SUDO="sudo -n"; fi',
    'INSTALL="$SUDO install"',
    "check_gh() {",
    "  GH_VERSION=",
    '  [ -x "/usr/bin/gh" ] || return 1',
    '  gh_line="$("/usr/bin/gh" --version 2>/dev/null | head -n 1)"',
    '  case "$gh_line" in "gh version "*) ;; *) return 1 ;; esac',
    '  gh_raw="${gh_line#gh version }"',
    '  gh_raw="${gh_raw%% *}"',
    '  gh_ver="${gh_raw%%[-+]*}"',
    '  case "$gh_ver" in *[!0-9.]*|.*|*.|*..*|*.*.*.*) return 1 ;; *.*.*) ;; *) return 1 ;; esac',
    '  GH_VERSION="$gh_raw"',
    '  gh_major="${gh_ver%%.*}"; gh_rest="${gh_ver#*.}"; gh_minor="${gh_rest%%.*}"; gh_patch="${gh_rest#*.}"',
    `  [ "$gh_major" -ne ${minMajor} ] && { [ "$gh_major" -gt ${minMajor} ] && return 0 || return 1; }`,
    `  [ "$gh_minor" -ne ${minMinor} ] && { [ "$gh_minor" -gt ${minMinor} ] && return 0 || return 1; }`,
    `  [ "$gh_patch" -ne ${minPatch} ] && { [ "$gh_patch" -gt ${minPatch} ] && return 0 || return 1; }`,
    '  case "${gh_raw%%+*}" in *-*) return 1 ;; esac',
    "}",
    "if ! check_gh; then",
    `  command -v apt-get >/dev/null 2>&1 || { echo "eve-code requires gh >= ${minGhVersion} at /usr/bin/gh\${GH_VERSION:+ (found $GH_VERSION)} or apt-get to install it" >&2; exit 1; }`,
    '  [ -z "$SUDO" ] || command -v sudo >/dev/null 2>&1 || { echo "eve-code needs root or sudo to install gh" >&2; exit 1; }',
    '  APT_INSTALL="$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends"',
    "  command -v curl >/dev/null 2>&1 && [ -s /etc/ssl/certs/ca-certificates.crt ] || { $SUDO apt-get update; $APT_INSTALL ca-certificates curl; }",
    '  GH_TMP="$(mktemp -d)"',
    "  trap 'rm -rf \"$GH_TMP\"' EXIT",
    '  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o "$GH_TMP/githubcli-archive-keyring.gpg"',
    '  GH_ARCH="$(dpkg --print-architecture)"',
    '  [ -n "$GH_ARCH" ] || { echo "eve-code could not determine package architecture for gh" >&2; exit 1; }',
    "  $INSTALL -d -m 755 /etc/apt/keyrings /etc/apt/sources.list.d /etc/apt/preferences.d",
    '  $INSTALL -m 644 "$GH_TMP/githubcli-archive-keyring.gpg" /etc/apt/keyrings/githubcli-archive-keyring.gpg',
    '  printf \'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main\\n\' "$GH_ARCH" > "$GH_TMP/github-cli.list"',
    '  $INSTALL -m 644 "$GH_TMP/github-cli.list" /etc/apt/sources.list.d/github-cli.list',
    "  printf 'Package: gh\\nPin: origin cli.github.com\\nPin-Priority: 1000\\n' > \"$GH_TMP/github-cli\"",
    '  $INSTALL -m 644 "$GH_TMP/github-cli" /etc/apt/preferences.d/github-cli',
    "  $SUDO apt-get update",
    "  $APT_INSTALL gh",
    `  check_gh || { echo "eve-code requires gh >= ${minGhVersion} at /usr/bin/gh\${GH_VERSION:+ (found $GH_VERSION)}" >&2; exit 1; }`,
    "fi",
    `chmod 755 ${quote(paths.ghWrapper)} ${quote(paths.signedCommit)}`,
    `$INSTALL -d -o root -g root -m 755 ${quote(paths.trustedRoot)}`,
    `$INSTALL -m 755 /usr/bin/gh ${quote(paths.ghReal)}`,
    `$INSTALL -m 755 ${quote(paths.signedCommit)} ${quote(paths.trustedSignedCommit)}`,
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
