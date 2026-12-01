import { AI_GATEWAY_API_KEY_ENV_VAR } from "../ai-gateway-api-key.js";
import {
  hasEnvValue,
  resolveGatewayCredential,
  type GatewayCredentialResolution,
} from "#internal/resolve-model-endpoint-status.js";
import type { ApplyAiGatewayCredentialDeps } from "../boxes/apply-ai-gateway-credential.js";
import { findEnvFileWithKey } from "../boxes/detect-ai-gateway.js";
import type { LinkProjectDeps } from "../boxes/link-project.js";
import type { ResolveProvisioningDeps } from "../boxes/resolve-provisioning.js";
import { detectProjectIdentity } from "../project-resolution.js";
import type { Prompter } from "../prompter.js";
import { WizardCancelledError } from "../step.js";
import pc from "#compiled/picocolors/index.js";

import { gatewaySteps, linkStep, provisionStep, runProjectRecipe, spinnerStep } from "./recipe.js";

export interface LinkFlowDeps {
  detectProjectIdentity: typeof detectProjectIdentity;
  findEnvFileWithKey: typeof findEnvFileWithKey;
  env: Record<string, string | undefined>;
  resolveProvisioning?: ResolveProvisioningDeps;
  linkProject?: LinkProjectDeps;
  applyAiGatewayCredential?: ApplyAiGatewayCredentialDeps;
}

type LinkFlowResult =
  | {
      kind: "done";
      resolution?: GatewayCredentialResolution;
    }
  | { kind: "cancelled" };

export async function runLinkFlow(input: {
  appRoot: string;
  prompter: Prompter;
  signal?: AbortSignal;
  projectSelection?: "create-or-link" | "existing-only";
  teamSelectMessage?: (currentTeam: string) => string;
  deps?: Partial<LinkFlowDeps>;
}): Promise<LinkFlowResult> {
  const { appRoot, prompter, signal, projectSelection = "existing-only" } = input;
  const deps: LinkFlowDeps = {
    detectProjectIdentity,
    findEnvFileWithKey,
    env: process.env,
    ...input.deps,
  };

  const identity = await spinnerStep(prompter, "Checking the current Vercel link...", signal, () =>
    deps.detectProjectIdentity(appRoot, { signal }),
  );
  if (identity === undefined) {
    const [gatewayKey, oidc] = await Promise.all([
      deps.findEnvFileWithKey(appRoot, AI_GATEWAY_API_KEY_ENV_VAR),
      deps.findEnvFileWithKey(appRoot, "VERCEL_OIDC_TOKEN"),
    ]);
    const credentialFile = gatewayKey ?? oidc;
    if (credentialFile !== undefined && input.teamSelectMessage === undefined) {
      prompter.log.message(
        `This directory is not linked to a Vercel project yet — the model currently runs on credentials from ${credentialFile}.`,
      );
    }
  } else {
    const where =
      identity.teamName === undefined
        ? pc.bold(identity.projectName)
        : `${pc.bold(identity.projectName)} in ${pc.bold(identity.teamName)}`;
    try {
      const choice = await prompter.select<"relink" | "dismiss">({
        message: `This directory is already linked to\n${where}`,
        options: [
          {
            value: "relink",
            label: "Link to another project",
          },
          { value: "dismiss", label: "Dismiss" },
        ],
      });
      if (choice === "dismiss") return { kind: "cancelled" };
    } catch (error) {
      if (error instanceof WizardCancelledError) {
        return { kind: "cancelled" };
      }
      throw error;
    }
  }

  const steps = [
    provisionStep(prompter, appRoot, {
      adoptExistingLink: false,
      projectSelection,
      teamSelectMessage: input.teamSelectMessage,
      deps: deps.resolveProvisioning,
    }),
    linkStep(prompter, { deps: deps.linkProject }),
    ...gatewaySteps(prompter, deps.applyAiGatewayCredential),
  ];
  const result = await runProjectRecipe({
    appRoot,
    prompter,
    project: { kind: "unresolved" },
    steps,
    signal,
  });
  if (result.kind === "cancelled") {
    return { kind: "cancelled" };
  }

  const [oidcFile, gatewayKeyFile] = await Promise.all([
    deps.findEnvFileWithKey(appRoot, "VERCEL_OIDC_TOKEN"),
    deps.findEnvFileWithKey(appRoot, AI_GATEWAY_API_KEY_ENV_VAR),
  ]);
  signal?.throwIfAborted();
  if (oidcFile === undefined && gatewayKeyFile === undefined) {
    prompter.log.warning(
      "Linked, but no model credential landed in an env file (VERCEL_OIDC_TOKEN or " +
        "AI_GATEWAY_API_KEY). Run `vercel env pull` once the project has AI Gateway access.",
    );
  }
  const resolution = resolveGatewayCredential({
    apiKeyInEnv: hasEnvValue(deps.env[AI_GATEWAY_API_KEY_ENV_VAR]),
    apiKeyFile: gatewayKeyFile,
    oidcFile,
  });
  if (resolution === undefined) return { kind: "done" };
  return { kind: "done", resolution };
}
