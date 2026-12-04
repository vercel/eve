import { randomUUID } from "node:crypto";

import { devBootPhase, type DevBootProgressReporter } from "#internal/dev-boot-progress.js";
import { findEveProjectContext } from "#internal/project-context.js";
import {
  resumeDevelopmentRuntimeArtifacts,
  suspendDevelopmentRuntimeArtifacts,
} from "#services/dev-client/runtime-artifacts.js";

import type { EveCliSetupStepEvent, EveCliSetupTerminalEvent } from "#cli/telemetry/index.js";

import type { DevelopmentCliOptions } from "./command-options.js";
import { resolveTuiDisplayOptions } from "./ui-options.js";
import type { DevelopmentTuiStartup } from "./tui/startup.js";
import type { RunDevelopmentTuiInput } from "./tui/tui.js";
import type { StartupOnboardingResult } from "./tui/startup-onboarding.js";
import { resolveTuiTitle } from "./tui/target.js";
import type { DevelopmentUrlTarget } from "./url-target.js";
import type { CommandLifecycle } from "../shutdown.js";

export async function runInteractiveDevelopmentUi(input: {
  readonly applicationRoot: string;
  readonly lifecycle?: CommandLifecycle;
  readonly options: DevelopmentCliOptions;
  readonly remoteTarget?: DevelopmentUrlTarget;
  readonly report?: DevBootProgressReporter;
  readonly runDevelopmentTui?: (input: RunDevelopmentTuiInput) => Promise<void>;
  readonly onOnboardingStep?: (input: EveCliSetupStepEvent) => void;
  readonly onOnboardingTerminal?: (input: EveCliSetupTerminalEvent) => void;
  readonly server: {
    readonly appRoot?: string;
    readonly createSession?: () => Promise<import("#shared/session.js").SessionHandle>;
    readonly initialAgentInfo?: import("#client/agent-info-types.js").AgentInfoResult;
    readonly readAgentInfo?: () => Promise<
      import("#client/agent-info-types.js").AgentInfoResult | undefined
    >;
    readonly ready?: Promise<void>;
    readonly serverUrl: string;
  };
  readonly startup?: DevelopmentTuiStartup;
  readonly startupOnboarding?: StartupOnboardingResult | undefined;
}): Promise<void> {
  const runDevelopmentTui = await devBootPhase(
    "loading interactive UI",
    async () => input.runDevelopmentTui ?? (await import("#cli/dev/tui/tui.js")).runDevelopmentTui,
    input.report,
  );
  const projectContext = await findEveProjectContext(input.applicationRoot);
  const workspaceRoot =
    projectContext?.environmentRoot ?? input.server.appRoot ?? input.applicationRoot;
  const agentRoot =
    projectContext?.kind === "workspace-member" ? projectContext.member.appRoot : undefined;
  const target =
    input.remoteTarget === undefined
      ? { kind: "local" as const, serverUrl: input.server.serverUrl, workspaceRoot, agentRoot }
      : { kind: "remote" as const, serverUrl: input.server.serverUrl, workspaceRoot, agentRoot };
  const display = resolveTuiDisplayOptions(input.options);
  const name = resolveTuiTitle({ name: input.options.name, target });
  if (name !== undefined) display.name = name;

  const tuiInput: RunDevelopmentTuiInput = {
    target,
    initialInput: input.options.input,
    onboard: input.options.onboard === true || input.options.onboarded === true,
    onBootProgress: input.report,
    onOnboardingStep: input.onOnboardingStep,
    onOnboardingTerminal: input.onOnboardingTerminal,
    lifecycle: input.lifecycle,
    ...(input.server.createSession !== undefined && {
      createSession: input.server.createSession,
      ...(input.server.initialAgentInfo !== undefined && {
        initialAgentInfo: input.server.initialAgentInfo,
      }),
      ...(input.server.readAgentInfo !== undefined && {
        readAgentInfo: input.server.readAgentInfo,
      }),
      ...(input.server.ready !== undefined && {
        serverReady: input.server.ready,
      }),
    }),
    ...display,
  };
  if (input.startup !== undefined) tuiInput.startup = input.startup;
  if (target.kind === "local") {
    tuiInput.withExclusiveTerminal = (task) =>
      withDevelopmentServerPaused(input.server.serverUrl, task);
  }
  if (input.startupOnboarding !== undefined) tuiInput.startupOnboarding = input.startupOnboarding;

  if (input.remoteTarget?.headers === undefined) {
    await runDevelopmentTui(tuiInput);
  } else {
    await runDevelopmentTui({ ...tuiInput, headers: input.remoteTarget.headers });
  }
}

export async function withDevelopmentServerPaused<T>(
  serverUrl: string,
  task: () => Promise<T>,
): Promise<T> {
  const leaseId = randomUUID();
  if (!(await suspendDevelopmentRuntimeArtifacts({ leaseId, serverUrl }))) {
    throw new Error("Could not pause the development server for setup.");
  }
  let outcome: { readonly error: unknown; readonly ok: false } | { readonly ok: true; value: T };
  try {
    outcome = { ok: true, value: await task() };
  } catch (error) {
    outcome = { error, ok: false };
  }

  const release = { leaseId, serverUrl, silent: true } as const;
  if (
    (await resumeDevelopmentRuntimeArtifacts(release)) === undefined &&
    (await resumeDevelopmentRuntimeArtifacts(release)) === undefined
  ) {
    throw new Error(
      "Could not resume the eve development server after setup. Restart eve dev before making further source changes.",
      outcome.ok ? undefined : { cause: outcome.error },
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
