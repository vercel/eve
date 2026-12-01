import { inspectApplication } from "#services/inspect-application.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";

import type { DeployProjectDeps } from "../boxes/deploy-project.js";
import type { LinkProjectDeps } from "../boxes/link-project.js";
import type { ResolveProvisioningDeps } from "../boxes/resolve-provisioning.js";
import {
  detectDeployment,
  isProjectResolved,
  projectResolutionFromDeployment,
  type ProjectResolution,
} from "../project-resolution.js";
import type { Prompter } from "../prompter.js";

import { runInstallVercelCliFlow } from "./install-vercel-cli.js";
import { runLoginFlow } from "./login.js";
import {
  deployStep,
  linkStep,
  provisionStep,
  runHeadlessProjectRecipe,
  runProjectRecipe,
  spinnerStep,
} from "./recipe.js";

export interface DeployFlowDeps {
  detectDeployment: typeof detectDeployment;
  inspectApplication: typeof inspectApplication;
  runLoginFlow: typeof runLoginFlow;
  runInstallVercelCliFlow: typeof runInstallVercelCliFlow;
  resolveProvisioning?: ResolveProvisioningDeps;
  linkProject?: LinkProjectDeps;
  deployProject?: DeployProjectDeps;
}

export type DeployFlowResult =
  | { kind: "deployed"; productionUrl?: string }
  | { kind: "cancelled" }
  | { kind: "local-model" }
  | { kind: "needs-link" };

function productionUrlOf(project: ProjectResolution): string | undefined {
  return project.kind === "deployed" ? project.productionUrl : undefined;
}

export async function runDeployFlow(input: {
  appRoot: string;
  prompter: Prompter;
  signal?: AbortSignal;
  traceSampling?: boolean;
  interactive: boolean;
  deps?: Partial<DeployFlowDeps>;
}): Promise<DeployFlowResult> {
  const { appRoot, prompter, interactive, signal } = input;
  const deps: DeployFlowDeps = {
    detectDeployment,
    inspectApplication,
    runLoginFlow,
    runInstallVercelCliFlow,
    ...input.deps,
  };

  const routing = await deps.inspectApplication(appRoot).then(
    (application) => application.compiledState?.manifest.config.model?.routing,
    () => undefined,
  );
  if (isChatGptModelRouting(routing)) return { kind: "local-model" };

  const project = await spinnerStep(
    prompter,
    "Checking the current Vercel link...",
    signal,
    async () => {
      const deployment = await deps.detectDeployment(appRoot, { signal });
      return projectResolutionFromDeployment(deployment);
    },
  );

  const linked = isProjectResolved(project);
  if (!linked && !interactive) {
    return { kind: "needs-link" };
  }
  if (interactive) {
    let login = await deps.runLoginFlow({ appRoot, prompter, signal });
    if (login.kind === "cli-missing") {
      const install = await deps.runInstallVercelCliFlow({ appRoot, prompter, signal });
      if (install.kind === "cancelled") return { kind: "cancelled" };
      if (install.kind === "failed")
        throw new Error(
          "Could not install the Vercel CLI. Install it with `npm i -g vercel@latest`, then retry deployment.",
        );
      login = await deps.runLoginFlow({ appRoot, prompter, signal });
    }
    if (login.kind === "cancelled") return { kind: "cancelled" };
    if (login.kind !== "already" && login.kind !== "logged-in")
      throw new Error(
        login.kind === "unavailable"
          ? "Could not reach Vercel. Check your connection and retry deployment."
          : "Vercel login did not complete. Retry deployment to sign in.",
      );
  }

  const steps = linked
    ? [deployStep(prompter, { headless: !interactive, deps: deps.deployProject })]
    : [
        provisionStep(prompter, appRoot, { deps: deps.resolveProvisioning }),
        linkStep(prompter, { traceSampling: input.traceSampling, deps: deps.linkProject }),
        deployStep(prompter, { headless: !interactive, deps: deps.deployProject }),
      ];
  const run = { appRoot, prompter, project, steps, seed: { deploymentPending: true }, signal };
  if (!interactive) {
    const finalState = await runHeadlessProjectRecipe(run);
    return { kind: "deployed", productionUrl: productionUrlOf(finalState.project) };
  }
  const result = await runProjectRecipe(run);
  if (result.kind === "cancelled") {
    return { kind: "cancelled" };
  }
  return { kind: "deployed", productionUrl: productionUrlOf(result.state.project) };
}
