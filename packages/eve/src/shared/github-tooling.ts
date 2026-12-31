import signedCommitSource from "./gh-signed-commit.cjs?raw";

const TRUSTED_TOOLING_ROOT = "/usr/local/lib/eve-code";

export const GITHUB_TOOLING_PATHS = {
  ghReal: `${TRUSTED_TOOLING_ROOT}/gh`,
  trustedSignedCommit: `${TRUSTED_TOOLING_ROOT}/gh-signed-commit`,
} as const;

export const GH_SIGNED_COMMIT_VERSION = "7";

export const GH_SIGNED_COMMIT_SOURCE: string = signedCommitSource;
