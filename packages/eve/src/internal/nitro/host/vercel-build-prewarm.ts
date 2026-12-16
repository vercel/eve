import { isVercelBuildEnvironment } from "#shared/vercel-environment.js";
import { prewarmAppSandboxes } from "#runtime/sandbox/prewarm.js";

type PrewarmAppSandboxesInput = Parameters<typeof prewarmAppSandboxes>[0];

const JUST_BASH_PROVIDER_NAME = "just-bash";
const MISSING_VERCEL_BUILD_OIDC_ERROR =
  "Cannot build deployable Vercel output because this app's sandbox templates need preparation and " +
  "VERCEL_OIDC_TOKEN is missing. Run `vercel link` and `vercel pull`, then retry " +
  "`vercel build`. Do not deploy the generated .vercel/output.";

export async function runVercelBuildPrewarm(input: PrewarmAppSandboxesInput): Promise<boolean> {
  if (!isVercelBuildEnvironment()) {
    return false;
  }

  if (process.env.VERCEL_OIDC_TOKEN?.trim()) {
    await prewarmAppSandboxes(input);
    return true;
  }

  await prewarmAppSandboxes({
    ...input,
    async dispatch({ context, provider }) {
      if (provider.providerName === JUST_BASH_PROVIDER_NAME) {
        return await provider.implementation.prepare(context);
      }
      if (!context.isEmpty) throw new Error(MISSING_VERCEL_BUILD_OIDC_ERROR);
      return await provider.implementation.prepare({
        ...context,
        templateKey() {
          throw new Error(MISSING_VERCEL_BUILD_OIDC_ERROR);
        },
      });
    },
  });
  return true;
}
