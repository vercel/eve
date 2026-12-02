import type { SandboxSession } from "eve/sandbox";

import { commandFailureDetail } from "./command-failure.ts";
import {
  GH_SIGNED_COMMIT_SOURCE,
  GH_SIGNED_COMMIT_VERSION,
  ghWrapperSource,
  toolingPaths,
  vercelWrapperSource,
} from "./tooling.ts";

type ToolingSandbox = Pick<SandboxSession, "resolvePath" | "run" | "writeTextFile">;

const MIN_GH_VERSION = "2.82.1";
const MIN_GH_VERSION_PARTS = [2, 82, 1] as const;

export const CODE_TOOLING_REVALIDATION_KEY = `eve-code-tooling:5:${GH_SIGNED_COMMIT_VERSION}`;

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
  const [minMajor, minMinor, minPatch] = MIN_GH_VERSION_PARTS;
  return [
    "set -e",
    `mkdir -p ${quote(paths.root)}`,
    "if [ \"$(id -u)\" = 0 ]; then INSTALL=install; else INSTALL='sudo -n install'; fi",
    "gh_version() (",
    '  [ -x "$1" ] || exit 1',
    '  line="$("$1" --version 2>/dev/null | head -n 1)"',
    '  case "$line" in',
    '    "gh version "*)',
    '      ver="${line#gh version }"',
    '      ver="${ver%% *}"',
    '      ver="${ver%%[-+]*}"',
    "      ;;",
    "    *) exit 1 ;;",
    "  esac",
    '  case "$ver" in .*|*.) exit 1 ;; esac',
    "  set -f",
    "  IFS=.",
    "  set -- $ver",
    '  [ "$#" -eq 3 ] || exit 1',
    '  for part in "$1" "$2" "$3"; do',
    '    case "$part" in ""|*[!0-9]*) exit 1 ;; esac',
    "  done",
    '  printf \'%s.%s.%s\\n\' "$1" "$2" "$3"',
    ")",
    "gh_version_supported() (",
    "  set -f",
    "  IFS=.",
    "  set -- $1",
    `  [ "$1" -gt ${minMajor} ] && exit 0`,
    `  [ "$1" -lt ${minMajor} ] && exit 1`,
    `  [ "$2" -gt ${minMinor} ] && exit 0`,
    `  [ "$2" -lt ${minMinor} ] && exit 1`,
    `  [ "$3" -ge ${minPatch} ]`,
    ")",
    'GH_VERSION="$(gh_version /usr/bin/gh || true)"',
    'if [ -z "$GH_VERSION" ] || ! gh_version_supported "$GH_VERSION"; then',
    `  command -v apt-get >/dev/null 2>&1 || { echo "eve-code requires gh >= ${MIN_GH_VERSION} at /usr/bin/gh\${GH_VERSION:+ (found $GH_VERSION)} or apt-get to install it" >&2; exit 1; }`,
    '  if [ "$(id -u)" = 0 ]; then',
    "    APT=apt-get",
    "    APT_INSTALL='env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends'",
    "  else",
    "    command -v sudo >/dev/null 2>&1 || { echo 'eve-code needs root or sudo to install gh' >&2; exit 1; }",
    "    APT='sudo -n apt-get'",
    "    APT_INSTALL='sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends'",
    "  fi",
    "  if ! command -v curl >/dev/null 2>&1; then",
    "    $APT update && $APT_INSTALL ca-certificates curl",
    "  fi",
    '  GH_TMP="$(mktemp -d)"',
    "  trap 'rm -rf \"$GH_TMP\"' EXIT",
    '  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o "$GH_TMP/githubcli-archive-keyring.gpg"',
    '  GH_ARCH="$(dpkg --print-architecture)"',
    "  [ -n \"$GH_ARCH\" ] || { echo 'eve-code could not determine package architecture for gh' >&2; exit 1; }",
    "  $INSTALL -d -m 755 /etc/apt/keyrings /etc/apt/sources.list.d /etc/apt/preferences.d",
    '  $INSTALL -m 644 "$GH_TMP/githubcli-archive-keyring.gpg" /etc/apt/keyrings/githubcli-archive-keyring.gpg',
    '  printf \'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main\\n\' "$GH_ARCH" > "$GH_TMP/github-cli.list"',
    '  $INSTALL -m 644 "$GH_TMP/github-cli.list" /etc/apt/sources.list.d/github-cli.list',
    "  printf 'Package: gh\\nPin: origin cli.github.com\\nPin-Priority: 1000\\n' > \"$GH_TMP/github-cli\"",
    '  $INSTALL -m 644 "$GH_TMP/github-cli" /etc/apt/preferences.d/github-cli',
    '  rm -rf "$GH_TMP"',
    "  $APT update && $APT_INSTALL gh",
    "fi",
    'GH_VERSION="$(gh_version /usr/bin/gh || true)"',
    'if [ -z "$GH_VERSION" ] || ! gh_version_supported "$GH_VERSION"; then',
    `  echo "eve-code requires gh >= ${MIN_GH_VERSION} at /usr/bin/gh\${GH_VERSION:+ (found $GH_VERSION)}" >&2`,
    "  exit 1",
    "fi",
    `chmod 755 ${quote(paths.ghWrapper)} ${quote(paths.signedCommit)}`,
    `$INSTALL -d -o root -g root -m 755 ${quote(paths.trustedRoot)}`,
    `$INSTALL -m 755 /usr/bin/gh ${quote(paths.ghReal)}`,
    `$INSTALL -m 755 ${quote(paths.signedCommit)} ${quote(paths.trustedSignedCommit)}`,
    `$INSTALL -m 755 ${quote(paths.ghWrapper)} /usr/local/bin/gh`,
    `$INSTALL -m 755 ${quote(paths.trustedSignedCommit)} /usr/local/bin/gh-signed-commit`,
    ...(vercel
      ? [
          'if [ "$(id -u)" = 0 ]; then npm install -g vercel@latest; else sudo -n npm install -g vercel@latest; fi',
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
