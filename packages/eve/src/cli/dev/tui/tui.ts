import type { AgentInfoResult } from "#client/agent-info-types.js";
import type { EveCliSetupStepEvent, EveCliSetupTerminalEvent } from "#cli/telemetry/index.js";
import { Client } from "#client/index.js";
import type { DevBootProgressReporter } from "#internal/dev-boot-progress.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { appendUserAgentProduct } from "#internal/user-agent.js";
import type { CommandLifecycle } from "#cli/shutdown.js";
import {
  resolveLocalDevelopmentClientOptions,
  resolveRemoteDevelopmentClientOptions,
} from "#services/dev-client/client-options.js";
import { createDevelopmentCredentialGate } from "#services/dev-client/credential-gate.js";
import {
  resolveDevelopmentOidcToken,
  resolveLinkedDevelopmentOidcToken,
} from "#services/dev-client/request-headers.js";
import { isVercelAuthChallenge } from "#services/dev-client/vercel-auth-error.js";
import { resolveVercelDeployment } from "#setup/vercel-deployment.js";
import { toErrorMessage } from "#shared/errors.js";
import type { SessionHandle } from "#shared/session.js";

import { createPromptCommandHandler } from "./composer/prompt-command-handler.js";
import { promptCommandsFor } from "./composer/prompt-commands.js";
import { formatRemoteAuthChallengeMessage } from "#setup/remote-auth/remote-auth-result.js";
import { EveTUIRunner, type EveTUIRunnerOptions } from "./runner.js";
import { createDevDiagnostics } from "../diagnostics.js";
import { inlineArgumentSuggestions, type DevelopmentTuiStartup } from "./startup.js";
import type { StartupOnboardingResult } from "./startup-onboarding.js";
import { devTuiForTarget } from "./dev-layers.js";
import { remoteHost, type DevelopmentTuiTarget, type RemoteDevelopmentTarget } from "./target.js";
import type { TuiDefinition } from "./core/define-tui.js";
import type { TuiDisplayOptions } from "./types.js";

export type { DevelopmentTuiTarget } from "./target.js";

export interface RunDevelopmentTuiInput extends TuiDisplayOptions {
  readonly target: DevelopmentTuiTarget;
  readonly createSession?: () => Promise<SessionHandle>;
  readonly readAgentInfo?: () => Promise<AgentInfoResult | undefined>;
  readonly serverReady?: Promise<void>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly initialInput?: string;
  readonly initialSessionId?: string;
  readonly onboard?: boolean;
  readonly onOnboardingStep?: (input: EveCliSetupStepEvent) => void;
  readonly onOnboardingTerminal?: (input: EveCliSetupTerminalEvent) => void;
  readonly onBootProgress?: DevBootProgressReporter;
  withExclusiveTerminal?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly lifecycle?: CommandLifecycle;
  startup?: DevelopmentTuiStartup;
  startupOnboarding?: StartupOnboardingResult;
  readonly tui?: TuiDefinition;
}

function prepareRemoteTarget(target: RemoteDevelopmentTarget) {
  const credentials = createDevelopmentCredentialGate(target.serverUrl);
  return {
    target,
    credentials,
    resolveOidcToken: resolveDevelopmentOidcToken,
    resolveDeployment: (signal: AbortSignal) =>
      resolveVercelDeployment({
        workspaceRoot: target.workspaceRoot,
        host: remoteHost(target),
        signal,
      }),
  } satisfies NonNullable<EveTUIRunnerOptions["remote"]>;
}

type PreparedDevelopmentTuiTarget =
  | {
      readonly kind: "local";
      readonly target: Extract<DevelopmentTuiTarget, { kind: "local" }>;
    }
  | {
      readonly kind: "remote";
      readonly target: RemoteDevelopmentTarget;
      readonly remote: NonNullable<EveTUIRunnerOptions["remote"]>;
    };

function prepareDevelopmentTarget(target: DevelopmentTuiTarget): PreparedDevelopmentTuiTarget {
  return target.kind === "local"
    ? { kind: "local", target }
    : { kind: "remote", target, remote: prepareRemoteTarget(target) };
}

function withTuiUserAgent(
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const resolved = new Headers(headers);
  appendUserAgentProduct(resolved, `eve-tui/${resolveInstalledPackageInfo().version}`);
  return Object.fromEntries(resolved.entries());
}

export async function runDevelopmentTui(input: RunDevelopmentTuiInput): Promise<void> {
  const {
    target,
    createSession,
    readAgentInfo,
    serverReady,
    headers,
    initialInput,
    initialSessionId,
    onboard,
    onOnboardingStep,
    onOnboardingTerminal,
    onBootProgress,
    lifecycle,
    startup,
    startupOnboarding,
    withExclusiveTerminal,
    tui,
    ...display
  } = input;
  const prepared = prepareDevelopmentTarget(target);
  const { serverUrl } = target;
  const headerOptions = { headers: withTuiUserAgent(headers) };

  const client =
    createSession !== undefined
      ? undefined
      : new Client(
          prepared.kind === "local"
            ? resolveLocalDevelopmentClientOptions({
                ...headerOptions,
                interactiveClient: true,
                serverUrl,
                token: () => resolveLinkedDevelopmentOidcToken(prepared.target.workspaceRoot),
              })
            : resolveRemoteDevelopmentClientOptions({
                ...headerOptions,
                serverUrl,
                credentials: prepared.remote.credentials,
              }),
        );

  const options: EveTUIRunnerOptions = {
    ...display,
    promptCommandHandler: createPromptCommandHandler({ target }),
    availablePromptCommands: promptCommandsFor(target.kind),
    formatTransportError: (error) =>
      isVercelAuthChallenge(error)
        ? formatRemoteAuthChallengeMessage(serverUrl)
        : toErrorMessage(error),
  };
  if (createSession !== undefined) {
    options.createSession = createSession;
    if (serverUrl !== "") options.serverUrl = serverUrl;
    if (readAgentInfo !== undefined) options.readAgentInfo = readAgentInfo;
    if (serverReady !== undefined) options.serverReady = serverReady;
  } else {
    options.client = client;
    options.serverUrl = serverUrl;
  }
  if (target.kind === "local") {
    options.argumentSuggestions = inlineArgumentSuggestions(target.workspaceRoot);
  }
  if (prepared.kind === "local") {
    options.appRoot = prepared.target.workspaceRoot;
  } else {
    options.remote = prepared.remote;
  }
  if (initialInput !== undefined) options.initialInput = initialInput;
  if (initialSessionId !== undefined) options.initialSessionId = initialSessionId;
  if (startup !== undefined) {
    options.renderer = startup.renderer;
    options.startup = startup;
  }
  if (onboard !== undefined) options.onboard = onboard;
  if (startupOnboarding !== undefined) options.startupOnboarding = startupOnboarding;
  if (onOnboardingStep !== undefined) options.onOnboardingStep = onOnboardingStep;
  if (onOnboardingTerminal !== undefined) options.onOnboardingTerminal = onOnboardingTerminal;
  if (onBootProgress !== undefined) options.onBootProgress = onBootProgress;
  if (lifecycle !== undefined) options.lifecycle = lifecycle;
  if (withExclusiveTerminal !== undefined) options.withExclusiveTerminal = withExclusiveTerminal;
  options.tui = devTuiForTarget(target.kind, tui);

  const diagnostics =
    startup?.diagnostics ??
    (prepared.kind === "local"
      ? await createDevDiagnostics(prepared.target.workspaceRoot).catch(() => undefined)
      : undefined);
  if (diagnostics !== undefined) options.diagnostics = diagnostics;
  try {
    await new EveTUIRunner(options).run();
  } finally {
    await diagnostics?.close();
  }
}
