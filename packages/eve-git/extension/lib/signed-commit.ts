import signedCommitSource from "./gh-signed-commit.cjs?raw";
import signedPushSource from "./gh-signed-push.cjs?raw";
import gitSignedShimSource from "./git-signed-shim.sh?raw";

export const GH_SIGNED_COMMIT_VERSION = "7";

export const GH_SIGNED_COMMIT_SOURCE: string = signedCommitSource;

export const GH_SIGNED_PUSH_VERSION = "1";

export const GH_SIGNED_PUSH_SOURCE: string = signedPushSource;

export const GIT_SIGNED_SHIM_SOURCE: string = gitSignedShimSource;
