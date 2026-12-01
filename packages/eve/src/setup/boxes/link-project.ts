import { createPromptCommandOutput } from "#setup/cli/index.js";

import {
  detectProjectResolution,
  mergeProjectResolution,
  type ProjectResolution,
} from "../project-resolution.js";
import type { Prompter } from "../prompter.js";
import { requireProjectPath, type SetupState } from "../state.js";
import type { SetupBox } from "../step.js";
import {
  linkProject,
  unresolvedProject,
  type LinkProjectOperationOptions,
} from "../vercel-project.js";
import { defineStep } from "./step-recipe.js";

export interface LinkProjectDeps {
  linkProject: typeof linkProject;
  detectProjectResolution: typeof detectProjectResolution;
  unresolvedProject: typeof unresolvedProject;
}

interface LinkProjectOptions {
  prompter: Prompter;
  headless?: boolean;
  traceSampling?: boolean;
  deps?: LinkProjectDeps;
}

export function linkVercelProject(
  options: LinkProjectOptions,
): SetupBox<SetupState, null, ProjectResolution> {
  const deps = options.deps ?? { linkProject, detectProjectResolution, unresolvedProject };

  return defineStep<SetupState, ProjectResolution>({
    id: "link-project",

    when: (state) => state.vercelProject.kind !== "none",

    run: async ({ state, signal }) => {
      const plan = state.vercelProject;
      if (plan.kind === "none") {
        return deps.unresolvedProject();
      }
      const projectRoot = requireProjectPath(state);
      const linkOptions: LinkProjectOperationOptions = { signal };
      if (options.headless) linkOptions.headless = true;
      if (options.traceSampling !== undefined) linkOptions.traceSampling = options.traceSampling;
      const linked = await deps.linkProject(
        options.prompter,
        projectRoot,
        plan,
        createPromptCommandOutput(options.prompter.log),
        linkOptions,
      );
      signal?.throwIfAborted();
      if (!linked) {
        throw new Error(
          "Vercel project provisioning did not complete. Run `vercel link` manually, or re-run and choose not to deploy to Vercel.",
        );
      }
      const resolution = await deps.detectProjectResolution(projectRoot, { signal });
      if (resolution.kind === "unresolved") {
        throw new Error(
          "Linked the directory, but could not resolve the Vercel project from its link metadata.",
        );
      }
      if (resolution.projectId !== linked.projectId) {
        throw new Error(
          `The linked project does not match the selected project: expected ${linked.projectId}, found ${resolution.projectId}.`,
        );
      }
      return resolution;
    },

    writes: (project, state) => ({ project: mergeProjectResolution(state.project, project) }),
  });
}
