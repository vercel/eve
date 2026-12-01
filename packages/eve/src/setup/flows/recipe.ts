import { basename } from "node:path";

import { interactiveAsker, withAnswers } from "../ask.js";
import {
  applyAiGatewayCredential,
  type ApplyAiGatewayCredentialDeps,
} from "../boxes/apply-ai-gateway-credential.js";
import { detectAiGateway } from "../boxes/detect-ai-gateway.js";
import { deployProject, type DeployProjectDeps } from "../boxes/deploy-project.js";
import { linkVercelProject, type LinkProjectDeps } from "../boxes/link-project.js";
import {
  resolveProvisioning,
  type ResolveProvisioningOptions,
} from "../boxes/resolve-provisioning.js";
import type { ProjectResolution } from "../project-resolution.js";
import type { Prompter } from "../prompter.js";
import { runHeadless, runInteractive, type AnySetupBox, type RunResult } from "../runner.js";
import { createDefaultSetupState, snapshotSetupState, type SetupState } from "../state.js";
import type { OutputSink } from "../step.js";
import { withSpinner } from "../with-spinner.js";

export type ProvisionStepOptions = Omit<
  ResolveProvisioningOptions,
  "asker" | "prompter" | "targetDirectory" | "mode"
>;

export function provisionStep(
  prompter: Prompter,
  appRoot: string,
  options: ProvisionStepOptions = {},
): AnySetupBox<SetupState> {
  return resolveProvisioning({
    asker: withAnswers({ deploy: "vercel" })(interactiveAsker(prompter)),
    prompter,
    targetDirectory: appRoot,
    mode: { headless: false },
    ...options,
  });
}

export function linkStep(
  prompter: Prompter,
  options: { traceSampling?: boolean; deps?: LinkProjectDeps } = {},
): AnySetupBox<SetupState> {
  return linkVercelProject({ prompter, ...options });
}

export function gatewaySteps(
  prompter: Prompter,
  deps?: ApplyAiGatewayCredentialDeps,
): AnySetupBox<SetupState>[] {
  return [detectAiGateway(), applyAiGatewayCredential({ prompter, deps })];
}

export function deployStep(
  prompter: Prompter,
  options: { headless: boolean; deps?: DeployProjectDeps },
): AnySetupBox<SetupState> {
  return deployProject({ prompter, ...options });
}

export interface ProjectRecipeInput {
  appRoot: string;
  prompter: Prompter;
  project: ProjectResolution;
  steps: AnySetupBox<SetupState>[];
  seed?: Partial<SetupState>;
  signal?: AbortSignal;
}

function inProjectSetupState(
  appRoot: string,
  project: ProjectResolution,
  seed?: Partial<SetupState>,
): SetupState {
  return {
    ...createDefaultSetupState(),
    project,
    agentName: basename(appRoot),
    projectPath: { kind: "resolved", inPlace: true, path: appRoot },
    ...seed,
  };
}

function prompterSink(prompter: Prompter): OutputSink {
  return { write: (line) => prompter.log.message(line) };
}

export function runProjectRecipe(input: ProjectRecipeInput): Promise<RunResult<SetupState>> {
  const { appRoot, prompter, project, steps, seed, signal } = input;
  return runInteractive(
    steps,
    inProjectSetupState(appRoot, project, seed),
    prompterSink(prompter),
    {
      snapshot: snapshotSetupState,
      signal,
    },
  );
}

export function runHeadlessProjectRecipe(input: ProjectRecipeInput): Promise<SetupState> {
  const { appRoot, prompter, project, steps, seed, signal } = input;
  return runHeadless(steps, inProjectSetupState(appRoot, project, seed), prompterSink(prompter), {
    snapshot: snapshotSetupState,
    signal,
  });
}

export async function spinnerStep<T>(
  prompter: Prompter,
  message: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const value = await withSpinner(prompter, message, task);
  signal?.throwIfAborted();
  return value;
}
