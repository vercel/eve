import { join, resolve } from "node:path";

import { whimsyFor } from "#setup/cli/index.js";
import { byokProviderEnvVar } from "#setup/scaffold/index.js";

import { select, text, type Asker, type SelectOption } from "../ask.js";
import { pathExists } from "../path-exists.js";
import {
  detectProjectResolution,
  isProjectResolved,
  mergeProjectResolution,
  type ProjectResolution,
} from "../project-resolution.js";
import type { Prompter } from "../prompter.js";
import type {
  ProvisioningMode,
  ResolvedAiGateway,
  ResolvedVercelProject,
  ResolvedVercelProjectSpec,
  SetupState,
  WiringMode,
} from "../state.js";
import type { SetupBox } from "../step.js";
import {
  assertNewProjectNameAvailable,
  isVercelAuthenticated,
  pickNewProjectName,
  pickProject,
  pickTeam,
  requireAuth,
  resolveProjectByNameOrId,
  resolveTeam,
  validateTeam,
} from "../vercel-project.js";
import { withSpinner } from "../with-spinner.js";
import type { VercelTeamRequirement } from "../vercel-project-api.js";
import { defineStep } from "./step-recipe.js";

export interface ResolveProvisioningDeps {
  requireAuth: typeof requireAuth;
  isVercelAuthenticated: typeof isVercelAuthenticated;
  detectProjectResolution: typeof detectProjectResolution;
  pathExists: typeof pathExists;
  validateTeam: typeof validateTeam;
  resolveTeam: typeof resolveTeam;
  pickTeam: typeof pickTeam;
  pickProject: typeof pickProject;
  pickNewProjectName: typeof pickNewProjectName;
  assertNewProjectNameAvailable: typeof assertNewProjectNameAvailable;
  resolveProjectByNameOrId: typeof resolveProjectByNameOrId;
}

export interface ResolveProvisioningOptions {
  asker: Asker;
  prompter: Prompter;
  targetDirectory?: string;
  mode?: ProvisioningMode;
  adoptExistingLink?: boolean;
  projectSelection?: "create-or-link" | "existing-only";
  teamSelectMessage?: (currentTeam: string) => string;
  teamRequirement?: VercelTeamRequirement;
  deps?: ResolveProvisioningDeps;
}

interface ResolvedProvisioning {
  vercelProject: ResolvedVercelProject;
  aiGateway: ResolvedAiGateway;
  modelWiring: WiringMode;
  project?: ProjectResolution;
}

function planFor(
  aiGateway: ResolvedAiGateway,
  vercelProject: ResolvedVercelProject = { kind: "none" },
): ResolvedProvisioning {
  return {
    vercelProject,
    aiGateway,
    modelWiring: aiGateway.kind === "byop" ? "self" : "gateway",
  };
}

function vercelPlan(vercelProject: ResolvedVercelProjectSpec): ResolvedProvisioning {
  return planFor({ kind: "inherit" }, vercelProject);
}

function connectSlugs(state: Readonly<SetupState>): string[] {
  return state.connectionSelection
    .filter((plan) => plan.entry.auth?.kind === "connect")
    .map((plan) => plan.slug);
}

function row<T>(id: string, value: T, label: string, hint?: string): SelectOption<T> {
  return { id, value, label, hint };
}

function projectChoices(agentName: string): SelectOption<"new" | "link">[] {
  return [
    row("new", "new", "Create a new project", `Name: ${agentName}`),
    row("link", "link", "Link an existing project"),
  ];
}

export function resolveProvisioning(
  options: ResolveProvisioningOptions,
): SetupBox<SetupState, null, ResolvedProvisioning> {
  const deps = options.deps ?? {
    requireAuth,
    isVercelAuthenticated,
    detectProjectResolution,
    pathExists,
    validateTeam,
    resolveTeam,
    pickTeam,
    pickProject,
    pickNewProjectName,
    assertNewProjectNameAvailable,
    resolveProjectByNameOrId,
  };
  const parent = (): string => resolve(options.targetDirectory ?? process.cwd());

  if (options.mode?.headless === true) {
    throw new Error(
      "Headless provisioning is not available here. Run `eve link --non-interactive` or the interactive flow.",
    );
  }

  async function adoptedLink(
    state: Readonly<SetupState>,
    signal?: AbortSignal,
  ): Promise<ProjectResolution | undefined> {
    if (state.projectPath.kind !== "resolved") return undefined;
    const path = state.projectPath.path;
    if (!(await deps.pathExists(join(path, ".vercel", "project.json")))) return undefined;
    return withSpinner(options.prompter, whimsyFor("project-detect"), async () => {
      const detected = await deps.detectProjectResolution(path, { signal });
      if (!isProjectResolved(detected)) return undefined;
      const authenticated = await deps.isVercelAuthenticated(path, { signal });
      return authenticated ? detected : undefined;
    });
  }

  async function vercelPlans(
    state: Readonly<SetupState>,
    signal?: AbortSignal,
  ): Promise<ResolvedProvisioning> {
    const { asker, prompter } = options;
    await deps.requireAuth(parent(), prompter, { signal });
    const team = await deps.pickTeam(prompter, parent(), undefined, {
      signal,
      selectMessage: options.teamSelectMessage,
      teamRequirement: options.teamRequirement,
    });
    const choices = projectChoices(state.agentName);
    const edited =
      options.projectSelection !== "existing-only" && prompter.selectEditable
        ? await prompter.selectEditable<"new" | "link">({
            message: "Vercel project",
            options: choices,
            initialValue: "new",
            editable: {
              value: "new",
              defaultValue: state.agentName,
              formatHint: (value) => `Name: ${value}`,
              validate: (value) =>
                value.trim().length === 0 ? "Project name cannot be empty." : undefined,
            },
          })
        : undefined;
    const choice =
      options.projectSelection === "existing-only"
        ? "link"
        : (edited?.value ??
          (await asker.ask(
            select<"new" | "link">({
              key: "vercel-project",
              message: "Vercel project",
              options: choices,
              recommended: "new",
              required: true,
            }),
          )));
    if (choice !== "new") {
      return vercelPlan(
        await deps.pickProject(prompter, parent(), team, {
          allowCreateWhenEmpty: options.projectSelection !== "existing-only",
          suggestedName: state.agentName,
          signal,
        }),
      );
    }
    const requestedName = edited?.kind === "edited" ? edited.text : state.agentName;
    const project = await deps.pickNewProjectName(prompter, parent(), team, requestedName, {
      signal,
    });
    return vercelPlan({ kind: "new", project, team });
  }

  async function localPlans(state: Readonly<SetupState>): Promise<ResolvedProvisioning> {
    const credential = await options.asker.ask(
      select<"api-key" | "local">({
        key: "credential",
        message: "How should your agent reach the model?",
        options: [
          row("api-key", "api-key", "Use my own AI Gateway API key", "AI_GATEWAY_API_KEY"),
          row("local", "local", "Use my own provider API key", byokProviderEnvVar(state.modelId)),
        ],
        recommended: "api-key",
        required: true,
      }),
    );
    if (credential === "local") return planFor({ kind: "byop" });
    const apiGatewayKey = await options.asker.ask(
      text({
        key: "gateway-api-key",
        message: "Enter your AI_GATEWAY_API_KEY",
        sensitive: true,
        environment: "AI_GATEWAY_API_KEY",
        validate: (value) => (value.trim().length === 0 ? "API key cannot be empty." : null),
        required: true,
      }),
    );
    return planFor({ kind: "byok", apiGatewayKey });
  }

  async function plans(
    state: Readonly<SetupState>,
    signal?: AbortSignal,
  ): Promise<ResolvedProvisioning> {
    const adopted =
      options.adoptExistingLink === false ? undefined : await adoptedLink(state, signal);
    if (adopted !== undefined) {
      options.prompter.log.info(
        "This directory is already linked to a Vercel project, so your agent will run there — " +
          "the AI Gateway authenticates through your Vercel login.",
      );
      return { ...planFor({ kind: "inherit" }), project: adopted };
    }
    const connected = connectSlugs(state);
    if (connected.length > 0) {
      const verb = connected.length === 1 ? "authenticates" : "authenticate";
      options.prompter.log.info(
        `${connected.join(", ")} ${verb} through Vercel Connect, so your agent will run on Vercel.`,
      );
      return vercelPlans(state, signal);
    }
    const onVercel = await options.asker.ask(
      select<boolean>({
        key: "deploy",
        message: "Where should your agent run?",
        options: [
          row("vercel", true, "On Vercel", "AI Gateway, Durable Workflow, Sandbox, and more"),
          row("local", false, "Locally for now", "run with eve dev, deploy any time later"),
        ],
        recommended: true,
        required: true,
      }),
    );
    return onVercel ? vercelPlans(state, signal) : localPlans(state);
  }

  return defineStep<SetupState, ResolvedProvisioning>({
    id: "resolve-provisioning",

    run: ({ state, signal }) => plans(state, signal),

    writes: ({ vercelProject, aiGateway, modelWiring, project }, state) => ({
      vercelProject,
      aiGateway,
      modelWiring,
      project:
        project === undefined ? state.project : mergeProjectResolution(state.project, project),
    }),
  });
}
