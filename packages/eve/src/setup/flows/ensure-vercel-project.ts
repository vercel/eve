import type { LinkProjectDeps } from "../boxes/link-project.js";
import type { ResolveProvisioningDeps } from "../boxes/resolve-provisioning.js";
import type { Prompter } from "../prompter.js";
import { readProjectLink, type VercelProjectReference } from "../project-resolution.js";
import { WizardCancelledError } from "../step.js";
import { requireAuth } from "../vercel-project.js";
import { checkTeamRequirement, type VercelTeamRequirement } from "../vercel-project-api.js";
import { runLoginFlow } from "./login.js";
import { linkStep, provisionStep, runProjectRecipe } from "./recipe.js";

export interface EnsureVercelProjectDeps {
  resolveProvisioning?: ResolveProvisioningDeps;
  linkProject?: LinkProjectDeps;
  readProjectLink: typeof readProjectLink;
  requireAuth: typeof requireAuth;
  runLoginFlow: typeof runLoginFlow;
}

export async function ensureVercelProject(input: {
  appRoot: string;
  prompter: Prompter;
  signal?: AbortSignal;
  teamSelectMessage?: (currentTeam: string) => string;
  teamRequirement?: VercelTeamRequirement;
  deps?: Partial<EnsureVercelProjectDeps>;
}): Promise<VercelProjectReference> {
  const deps = { readProjectLink, requireAuth, runLoginFlow, ...input.deps };
  const login = await deps.runLoginFlow({
    appRoot: input.appRoot,
    prompter: input.prompter,
    signal: input.signal,
    allowLogin: false,
  });
  if (login.kind === "cancelled") throw new WizardCancelledError();
  if (login.kind !== "already" && login.kind !== "logged-in") {
    await deps.requireAuth(input.appRoot, input.prompter, { signal: input.signal });
  }

  const existing = await deps.readProjectLink(input.appRoot);
  if (existing !== undefined) {
    if (input.teamRequirement) {
      const issue = await checkTeamRequirement(
        input.appRoot,
        existing.orgId,
        input.teamRequirement,
        { signal: input.signal },
      );
      if (issue)
        throw new Error(
          `Cannot configure the linked Vercel team. ${issue} Run \`eve link\` to choose another team, or ask its owner to finish setup.`,
        );
    }
    return existing;
  }

  const result = await runProjectRecipe({
    appRoot: input.appRoot,
    prompter: input.prompter,
    project: { kind: "unresolved" },
    steps: [
      provisionStep(input.prompter, input.appRoot, {
        adoptExistingLink: false,
        projectSelection: "create-or-link",
        teamSelectMessage: input.teamSelectMessage,
        teamRequirement: input.teamRequirement,
        deps: deps.resolveProvisioning,
      }),
      linkStep(input.prompter, { deps: deps.linkProject }),
    ],
    signal: input.signal,
  });
  if (result.kind === "cancelled") {
    input.signal?.throwIfAborted();
    throw new WizardCancelledError();
  }

  const linked = await deps.readProjectLink(input.appRoot);
  if (linked === undefined) throw new Error("Vercel project linking failed.");
  return linked;
}
