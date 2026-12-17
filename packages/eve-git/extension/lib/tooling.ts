const TRUSTED_TOOLING_ROOT = "/usr/local/lib/eve-code";

export const GITHUB_TOOLING_PATHS = {
  ghReal: `${TRUSTED_TOOLING_ROOT}/gh`,
  trustedGitSignedDir: `${TRUSTED_TOOLING_ROOT}/git-signed`,
  trustedGitSignedShim: `${TRUSTED_TOOLING_ROOT}/git-signed/git`,
  trustedSignedCommit: `${TRUSTED_TOOLING_ROOT}/gh-signed-commit`,
  trustedSignedPush: `${TRUSTED_TOOLING_ROOT}/gh-signed-push`,
} as const;
