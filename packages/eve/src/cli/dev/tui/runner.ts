import type { EveCliSetupStepEvent, EveCliSetupTerminalEvent } from "#cli/telemetry/index.js";
import type { ConversationState, FollowAgents } from "#client/conversation-state.js";
import type { AgentInfoResult, Client } from "#client/index.js";
import { ClientError } from "#client/client-error.js";
import {
  attachSessionStore,
  createSessionHandleStore,
  detachSessionStore,
  SessionStore,
  type SessionStoreSnapshot,
} from "#client/session-store.js";
import { isAbortError } from "#client/session-store-helpers.js";
import type { SendTurnPayload } from "#client/types.js";
import { devBootPhase, type DevBootProgressReporter } from "#internal/dev-boot-progress.js";
import {
  activeTurn,
  delivery,
  failure,
  turn as readTurn,
} from "#protocol/session-projection/public-view.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { probeAgentInfo } from "#services/dev-client/agent-info-probe.js";
import type { DevelopmentCredentialGate } from "#services/dev-client/credential-gate.js";
import { inspectApplication } from "#services/inspect-application.js";
import type { detectProjectIdentity } from "#setup/project-resolution.js";
import type { RemoteAuthFlow } from "#setup/remote-auth/remote-auth.js";
import { describeRemoteAuthCompletedMutations } from "#setup/remote-auth/remote-auth-result.js";
import type { getVercelAuthStatus } from "#setup/vercel-project.js";
import { toErrorMessage } from "#shared/errors.js";
import type { SessionHandle } from "#shared/session.js";

import type { CommandLifecycle } from "../../shutdown.js";
import type { DevDiagnostics } from "../diagnostics.js";
import type { PromptArgumentSuggestion } from "./composer/argument-typeahead.js";
import { CommandRouter } from "./composer/command-router.js";
import type {
  AgentTUIInput,
  AgentTUIRenderer,
  AgentTUISessionOptions,
  PromptCommandHandler,
  PromptCommandOutcome,
  TerminalInput,
  TerminalOutput,
} from "./contracts.js";
import { conversationView, isWorking, tuiSessionData } from "./transcript/conversation-view.js";
import { EnvironmentMonitor } from "./session/environment-monitor.js";
import {
  formatStrandedSessionNotice,
  interruptedError,
  isInterruptedError,
  localFailureHint,
} from "./session/errors.js";
import { HitlAdapter } from "./modals/hitl-adapter.js";
import { buildAgentTree, ROOT_AGENT_ID, type AgentTreeNode } from "./composer/agent-switcher.js";
import { coalesceQueuedMessages, MessageQueue } from "./composer/message-queue.js";
import {
  parsePromptCommand,
  PROMPT_COMMANDS,
  type ArgumentTypeaheadCommand,
  type PromptCommandSpec,
} from "./composer/prompt-commands.js";
import {
  createRemoteConnectionController,
  type RemoteConnectionController,
  type RemoteConnectionControllerOptions,
} from "./session/remote-connection.js";
import { prepareRemoteTuiAccess } from "./session/remote-startup.js";
import { SessionObservers } from "./session/session-observers.js";
import type { BootDetection } from "./setup/setup-issues.js";
import type { StartupOnboardingResult } from "./startup-onboarding.js";
import type { RemoteDevelopmentTarget } from "./target.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import type { TuiDisplayOptions } from "./types.js";

export type {
  AgentTUIAgentHeader,
  AgentTUIInput,
  AgentTUIInputContext,
  AgentTUIInputOption,
  AgentTUIInputQuestion,
  AgentTUIInputQuestionResponse,
  AgentTUIRenderer,
  AgentTUISessionOptions,
  AgentTUIToolApprovalRequest,
  AgentTUIToolApprovalResponse,
  CommandPresentation,
  PromptCommandHandler,
  PromptCommandHandlerContext,
  PromptCommandOutcome,
} from "./contracts.js";
export { registryHandoffAddress } from "./session/session-observers.js";

type TuiStartup = {
  finish(): { draft: string; queued: readonly string[] };
};

export type EveTUIRunnerOptions = TuiDisplayOptions & {
  client?: Client;
  initialSessionId?: string;
  session?: SessionHandle;
  createSession?: () => Promise<SessionHandle>;
  readAgentInfo?: () => Promise<AgentInfoResult | undefined>;
  serverReady?: Promise<void>;
  renderer?: AgentTUIRenderer;
  screen?: TerminalOutput;
  userInput?: TerminalInput;
  formatTransportError?: (error: unknown) => string;
  serverUrl?: string;
  appRoot?: string;
  initialInput?: string;
  onboard?: boolean;
  startupOnboarding?: StartupOnboardingResult;
  onOnboardingStep?: (input: EveCliSetupStepEvent) => void;
  onOnboardingTerminal?: (input: EveCliSetupTerminalEvent) => void;
  promptCommandHandler?: PromptCommandHandler;
  availablePromptCommands?: readonly PromptCommandSpec[];
  argumentSuggestions?: (
    command: ArgumentTypeaheadCommand,
  ) => Promise<readonly PromptArgumentSuggestion[]>;
  withExclusiveTerminal?: <T>(task: () => Promise<T>) => Promise<T>;
  remote?: {
    readonly target: RemoteDevelopmentTarget;
    readonly credentials: DevelopmentCredentialGate;
    readonly resolveOidcToken: NonNullable<RemoteConnectionControllerOptions["resolveOidcToken"]>;
    readonly resolveDeployment: NonNullable<RemoteConnectionControllerOptions["resolveDeployment"]>;
    readonly runAuthFlow?: RemoteAuthFlow;
  };
  bootDetections?: readonly BootDetection[];
  detectProjectIdentity?: typeof detectProjectIdentity;
  inspectApplication?: typeof inspectApplication;
  getVercelAuthStatus?: typeof getVercelAuthStatus;
  onBootProgress?: DevBootProgressReporter;
  diagnostics?: DevDiagnostics;
  lifecycle?: CommandLifecycle;
  startup?: TuiStartup;
};

function hasOpenTurn(snapshot: SessionStore["snapshot"]): boolean {
  return activeTurn(snapshot.view) !== undefined;
}

export class EveTUIRunner {
  readonly #client?: Client;
  readonly #readAgentInfoOverride?: () => Promise<AgentInfoResult | undefined>;
  readonly #serverReady?: Promise<void>;
  #serverReadyTask?: Promise<void>;
  #serverBootState: "ready" | "pending" | "failed" = "ready";
  #serverBootError?: unknown;
  readonly #pendingStartupMessages = new MessageQueue();
  #pendingInitialOnboarding = false;

  readonly #store: SessionStore;
  readonly #renderer: AgentTUIRenderer;
  readonly #hitl: HitlAdapter;
  readonly #observers: SessionObservers;
  readonly #environment: EnvironmentMonitor;
  readonly #commands: CommandRouter;
  readonly #remoteConnection?: RemoteConnectionController;
  readonly #remoteAuthFlow?: RemoteAuthFlow;

  readonly #name: string;
  readonly #formatTransportError: (error: unknown) => string;
  readonly #serverUrl?: string;
  readonly #appRoot?: string;
  readonly #initialInput?: string;
  readonly #initialSessionId?: string;
  readonly #startup?: TuiStartup;
  readonly #onboard: boolean;
  readonly #startupOnboarding: StartupOnboardingResult | undefined;
  readonly #onOnboardingStep?: EveTUIRunnerOptions["onOnboardingStep"];
  readonly #onOnboardingTerminal?: EveTUIRunnerOptions["onOnboardingTerminal"];
  readonly #promptCommandHandler?: PromptCommandHandler;
  readonly #lifecycle?: CommandLifecycle;

  #onBootProgress?: DevBootProgressReporter;
  #reportedFirstResponse = false;
  #startupActive = true;
  #disposed = false;
  #sentMessage?: { readonly text: string; deliveryId?: string };
  #cancelRequested = false;
  readonly #readOnlyChildIds = new Set<string>();
  readonly #closedChildIds = new Set<string>();
  #agentTree: readonly AgentTreeNode[] = [];
  #focusedChild?: {
    readonly id: string;
    readonly store: SessionStore;
    readonly unsubscribe: () => void;
  };
  #renderedResuming = false;
  #resumeTask?: Promise<void>;
  #inputController?: AbortController;

  constructor(options: EveTUIRunnerOptions) {
    this.#client = options.client;
    if (options.readAgentInfo !== undefined) this.#readAgentInfoOverride = options.readAgentInfo;
    if (options.serverReady !== undefined) {
      this.#serverReady = options.serverReady;
      this.#serverBootState = "pending";
    }
    this.#lifecycle = options.lifecycle;
    this.#name = options.name ?? "eve";
    this.#formatTransportError = options.formatTransportError ?? toErrorMessage;
    this.#serverUrl = options.serverUrl;
    this.#appRoot = options.appRoot;
    this.#initialInput = options.initialInput;
    this.#initialSessionId = options.initialSessionId;
    this.#startup = options.startup;
    this.#onboard = options.onboard === true;
    this.#startupOnboarding = options.startupOnboarding;
    this.#onOnboardingStep = options.onOnboardingStep;
    this.#onOnboardingTerminal = options.onOnboardingTerminal;
    this.#promptCommandHandler = options.promptCommandHandler;
    this.#onBootProgress = options.onBootProgress;

    this.#renderer = createRenderer(options);
    this.#hitl = new HitlAdapter(this.#renderer);
    this.#observers = new SessionObservers({
      diagnostics: options.diagnostics,
      appRoot: options.appRoot,
    });

    if (options.remote !== undefined && this.#client !== undefined) {
      this.#remoteAuthFlow = options.remote.runAuthFlow;
      this.#remoteConnection = createRemoteConnectionController({
        client: this.#client,
        credentials: options.remote.credentials,
        target: options.remote.target,
        onChange: (snapshot) => this.#renderer.setRemoteConnectionStatus?.(snapshot),
        resolveOidcToken: options.remote.resolveOidcToken,
        resolveDeployment: options.remote.resolveDeployment,
      });
    }

    this.#environment = new EnvironmentMonitor({
      appRoot: options.appRoot,
      client: options.client,
      name: this.#name,
      serverUrl: options.serverUrl,
      renderer: this.#renderer,
      remoteConnection: this.#remoteConnection,
      readAgentInfoOverride: options.readAgentInfo,
      bootDetections: options.bootDetections,
      detectProjectIdentity: options.detectProjectIdentity,
      getVercelAuthStatus: options.getVercelAuthStatus,
      isDisposed: () => this.#disposed,
      isStartupActive: () => this.#startupActive,
    });

    const followAgents: FollowAgents = (child) => {
      if (this.#store === undefined) return true;
      const snapshot = this.#store.snapshot;
      if ("taskId" in child.owner) {
        if (snapshot.status === "resuming") return false;
        const tables = sessionTables(snapshot.view);
        if (tables.tasks[child.owner.taskId]?.status === "ended") return false;
      }
      return true;
    };

    this.#store =
      options.session !== undefined || options.createSession !== undefined
        ? createSessionHandleStore({
            createSession: options.createSession,
            followAgents,
            session: options.session,
          })
        : new SessionStore({
            client: options.client,
            followAgents,
            ...(options.initialSessionId !== undefined && {
              initialSession: { sessionId: options.initialSessionId, streamIndex: 0 },
            }),
          });
    this.#store.setCallbacks({
      onEvent: (event) => this.#observers.recordEvent(event, () => this.#store.snapshot.view),
      onSessionChange: (session) => {
        if (session !== undefined) this.#renderer.setSessionId?.(session.sessionId);
      },
      prepareSend: (input) => this.#prepareSend(input),
    });

    this.#commands = new CommandRouter({
      appRoot: options.appRoot,
      store: this.#store,
      renderer: this.#renderer,
      lifecycle: options.lifecycle,
      promptCommandHandler: options.promptCommandHandler,
      availablePromptCommands: options.availablePromptCommands ?? PROMPT_COMMANDS,
      withExclusiveTerminal: options.withExclusiveTerminal,
      inspectApplication: options.inspectApplication ?? inspectApplication,
      formatTransportError: this.#formatTransportError,
      isStopped: () => this.#isStopped(),
      isStartupActive: () => this.#startupActive,
      serverBootFailed: () => ({
        failed: this.#serverBootState === "failed",
        error: this.#serverBootError,
      }),
      cancelTurn: () => this.#cancelTurn(),
      clearRunnerState: () => this.#clearRunnerState(),
      applyCommandEffect: (effect) => this.#environment.applyCommandEffect(effect),
      refreshHeaderFromRemoteConnection: () =>
        this.#environment.refreshHeaderFromRemoteConnection(),
    });
  }

  async run(): Promise<void> {
    const onStop = () => this.#renderer.requestInterrupt?.();
    if (this.#lifecycle?.signal.aborted === true) onStop();
    else this.#lifecycle?.signal.addEventListener("abort", onStop, { once: true });
    const unsubscribe = this.#store.subscribe(() => this.#renderSnapshot());
    this.#renderer.onAgentFocusChange?.((agentId) => this.#focusChildSession(agentId));
    attachSessionStore(this.#store);
    try {
      await this.#run();
    } catch (error) {
      if (!isInterruptedError(error)) throw error;
    } finally {
      this.#lifecycle?.signal.removeEventListener("abort", onStop);
      this.#disposed = true;
      this.#disposeFocusedChild();
      this.#inputController?.abort();
      unsubscribe();
      detachSessionStore(this.#store);
      this.#renderer.shutdown?.();
      this.#environment.dispose();
      this.#remoteConnection?.dispose();
    }
  }

  async #run(): Promise<void> {
    const title = this.#name;
    let prompt: string | undefined;
    let initialDraft: string | undefined;

    if (this.#serverReady !== undefined) {
      this.#renderer.setStartupPhase?.("compiling");
      this.#reportBeforeFirstPaint();
      this.#environment.refreshIdentity();
      const startup = this.#startup?.finish();
      initialDraft = startup?.draft ?? this.#initialInput;
      prompt = coalesceQueuedMessages(startup?.queued ?? []);
      if (this.#startup === undefined) {
        this.#renderer.renderAgentHeader?.({
          name: this.#name,
          serverUrl: this.#serverUrl ?? "",
          localDevelopment: this.#appRoot !== undefined,
        });
      }
      this.#serverReadyTask = this.#awaitServerReady(this.#serverReady);
    } else {
      const booted = await this.#bootSynchronously(title);
      if (booted === undefined) return;
      initialDraft = booted.initialDraft;
      prompt = booted.prompt;
    }

    while (this.#lifecycle?.signal.aborted !== true && this.#renderer.exitRequested?.() !== true) {
      if (this.#pendingInitialOnboarding) {
        const next = await this.#runDeferredOnboarding(title, initialDraft, prompt);
        initialDraft = next.initialDraft;
        prompt = next.prompt;
        continue;
      }
      if (tuiSessionData(this.#store.snapshot).sessionFailed) {
        this.#replaceSession();
        continue;
      }
      if (this.#hitl.answerable(this.#store.snapshot.view).length > 0) {
        await this.#hitl.answerAll({
          title,
          getView: () => this.#store.snapshot.view,
          sendAnswer: (answer) => this.#store.send({ answers: [answer] }),
          isDisposed: () => this.#disposed,
          onError: (error) => this.#renderSendError("Error", error),
        });
        continue;
      }
      const registrySetup = isWorking(this.#store.snapshot.status)
        ? undefined
        : this.#observers.shiftRegistrySetup();
      if (registrySetup !== undefined) {
        this.#observers.setActiveRegistrySetup(registrySetup);
        try {
          this.#renderer.renderCommandInvocation?.(`/add ${registrySetup}`);
          await this.#commands.executeExtension(
            { type: "extension", name: "add", argument: registrySetup },
            "Add to your agent",
            { trigger: "command" },
          );
        } finally {
          this.#observers.setActiveRegistrySetup(undefined);
        }
        continue;
      }
      if (prompt === undefined) {
        const input = await this.#readInput({ title, initialDraft });
        initialDraft = undefined;
        if (input === undefined) continue;
        if (input.type === "cancel") {
          this.#cancelTurn(input.agentId);
          continue;
        }
        if (input.type === "close-agent") {
          this.#closeChildSession(input.agentId);
          continue;
        }
        if (input.type === "interrupt") {
          this.#replaceSession(
            "Stopped following the turn and started a new session. Earlier context was cleared; the interrupted turn may still be running on the server.",
          );
          continue;
        }
        if (input.agentId !== undefined && input.agentId !== ROOT_AGENT_ID) {
          const localCommand = parsePromptCommand(input.text);
          if (
            localCommand !== null &&
            (localCommand.type === "agents" ||
              localCommand.type === "exit" ||
              localCommand.type === "help" ||
              localCommand.type === "cancel")
          ) {
            if (localCommand.type === "cancel") {
              this.#cancelTurn(input.agentId);
              continue;
            }
            const outcome = await this.#commands.run(localCommand, title);
            if (outcome === "exit") return;
            continue;
          }
          this.#submitChildMessage(input.agentId, input.text);
          continue;
        }
        prompt = input.text;
      }
      const text = prompt;
      prompt = undefined;
      const command = parsePromptCommand(text);
      if (command === null) {
        if (this.#serverBootState === "pending") {
          if (!this.#enqueuePendingStartupMessage(text)) initialDraft = text;
          continue;
        }
        if (this.#serverBootState === "failed") {
          this.#renderer.renderError?.(
            "Startup failed",
            this.#formatTransportError(this.#serverBootError),
          );
          initialDraft = text;
          continue;
        }
        if (this.#resumeTask !== undefined) {
          await this.#resumeTask;
          if (this.#isStopped()) return;
        }
        this.#submitMessage(text);
        continue;
      }
      if (
        command.type === "extension" &&
        this.#serverBootState === "pending" &&
        this.#serverReadyTask !== undefined
      ) {
        await this.#serverReadyTask;
        if (this.#isStopped()) return;
        if (this.#pendingInitialOnboarding) {
          prompt = text;
          continue;
        }
      }
      const outcome = await this.#commands.run(command, title);
      if (outcome === "exit") return;
      if (outcome !== undefined) initialDraft = outcome.draft;
    }
  }

  async #bootSynchronously(
    title: string,
  ): Promise<{ readonly initialDraft?: string; readonly prompt?: string } | undefined> {
    this.#renderer.setStartupPhase?.("starting");
    await this.#loadInitialAgentInfo();
    this.#environment.refreshIdentity();

    const initialAgentOnboarding = this.#needsInitialAgentOnboarding(this.#environment.agentInfo);
    let startupOutcome = await this.#prepareRemoteStartup();
    if (initialAgentOnboarding) {
      this.#renderer.setStartupPhase?.("connecting");
      startupOutcome = await this.#runInitialAgentOnboarding(title);
    }
    if (this.#startupOnboarding?.reported === true) {
      await this.#environment.renderSetupIssues(this.#environment.agentInfo);
    }

    const startup = this.#startup?.finish();
    const completed = this.#completeStartup({
      initialDraft: startup?.draft ?? this.#initialInput,
      outcome: startupOutcome,
      queued: coalesceQueuedMessages(startup?.queued ?? []),
      showSuccessMessage: !initialAgentOnboarding,
    });
    if (this.#initialSessionId !== undefined && !this.#isStopped()) {
      this.#renderer.setStartupPhase?.("loading");
      const task: Promise<void> = this.#resumeInitialSession(startupOutcome)
        .then(() => undefined)
        .finally(() => {
          if (this.#resumeTask === task) this.#resumeTask = undefined;
          if (!this.#isStopped()) this.#renderer.setStartupPhase?.(undefined);
        });
      this.#resumeTask = task;
    }
    return completed;
  }

  async #prepareRemoteStartup(): Promise<PromptCommandOutcome | undefined> {
    let outcome: PromptCommandOutcome | undefined;
    if (this.#remoteConnection !== undefined && this.#renderer.setupFlow !== undefined) {
      const access = await prepareRemoteTuiAccess({
        connection: this.#remoteConnection,
        renderer: this.#renderer.setupFlow,
        signal: this.#lifecycle?.signal,
        runAuthFlow: this.#remoteAuthFlow,
      });
      if (access?.kind === "authenticated") {
        const connection = this.#remoteConnection.current().connection;
        if (connection.state === "ready") this.#environment.replaceAgentInfo(connection.info);
      } else if (access?.kind === "failed" || access?.kind === "unavailable") {
        outcome = {
          failed: true,
          message: access.kind === "failed" ? access.message : access.failure.message,
        };
      } else if (access?.kind === "cancelled") {
        outcome = { cancelled: true };
        if (access.completedMutations.length > 0) {
          outcome.message = `Completed before cancellation: ${describeRemoteAuthCompletedMutations(access.completedMutations).join(", ")}.`;
        }
      }
    }
    const remote = this.#remoteConnection?.current().connection;
    if (outcome === undefined && remote?.state === "ready" && remote.warning !== undefined) {
      outcome = { message: remote.warning };
    }
    return outcome;
  }

  async #resumeInitialSession(startupOutcome: PromptCommandOutcome | undefined): Promise<boolean> {
    if (startupOutcome?.cancelled || startupOutcome?.failed) {
      this.#resetConversation();
      return true;
    }
    try {
      if (this.#client !== undefined && this.#initialSessionId !== undefined) {
        for await (const _ of this.#client.sessions.attach(this.#initialSessionId).stream({
          follow: false,
          reconnect: false,
          signal: this.#lifecycle?.signal,
          startIndex: -1,
        })) {
          break;
        }
      }
      if (this.#isStopped() || this.#store.snapshot.session?.sessionId !== this.#initialSessionId) {
        return !this.#isStopped();
      }
      await this.#store.resume();
      if (this.#isStopped()) return false;
      if (this.#initialSessionId !== undefined) {
        this.#renderer.setSessionId?.(this.#initialSessionId);
      }
      return true;
    } catch (error) {
      if (this.#isStopped() || isAbortError(error)) return false;
      if (!this.#observers.isReportedError(error)) {
        this.#renderer.renderError?.("Session unavailable", this.#formatTransportError(error));
      }
      this.#resetConversation();
      return true;
    }
  }

  async #runDeferredOnboarding(
    title: string,
    initialDraft: string | undefined,
    deferredPrompt: string | undefined,
  ): Promise<{ readonly initialDraft?: string; readonly prompt?: string }> {
    this.#pendingInitialOnboarding = false;
    this.#serverBootState = "ready";
    this.#renderer.setStartupPhase?.("connecting");
    const startupOutcome = await this.#runInitialAgentOnboarding(title);
    if (this.#startupOnboarding?.reported === true) {
      await this.#environment.renderSetupIssues(this.#environment.agentInfo);
    }
    const completed = this.#completeStartup({
      initialDraft,
      outcome: startupOutcome,
      queued: this.#takePendingStartupPrompt(),
      showSuccessMessage: false,
    });
    if (startupOutcome?.cancelled || startupOutcome?.failed) {
      return { initialDraft: completed.initialDraft };
    }
    if (deferredPrompt !== undefined) {
      if (completed.prompt !== undefined) this.#submitMessage(completed.prompt);
      return { initialDraft: completed.initialDraft, prompt: deferredPrompt };
    }
    return completed;
  }

  async #loadInitialAgentInfo(): Promise<void> {
    if (this.#client === undefined || this.#serverUrl === undefined) {
      const info =
        this.#readAgentInfoOverride === undefined
          ? undefined
          : await this.#environment.readAgentInfo().catch(() => undefined);
      this.#reportBeforeFirstPaint();
      const headerInfo = this.#environment.replaceAgentInfo(info);
      if (!this.#onboard) await this.#environment.renderSetupIssues(headerInfo);
      return;
    }

    let info: AgentInfoResult | undefined;
    if (this.#remoteConnection !== undefined) {
      const connection = await this.#remoteConnection.check();
      if (connection.state === "ready") info = connection.info;
    } else {
      const client = this.#client;
      try {
        const probe = await devBootPhase(
          "connecting to agent",
          () => probeAgentInfo({ client, timeoutMs: 2000 }),
          this.#onBootProgress,
        );
        if (probe.kind === "ready") info = probe.info;
      } catch {
        info = undefined;
      }
    }
    this.#reportBeforeFirstPaint();
    const headerInfo = this.#environment.replaceAgentInfo(info);
    if (!this.#onboard) await this.#environment.renderSetupIssues(headerInfo);
  }

  #completeStartup(input: {
    readonly initialDraft?: string;
    readonly outcome?: PromptCommandOutcome;
    readonly queued?: string;
    readonly showSuccessMessage: boolean;
  }): { readonly initialDraft?: string; readonly prompt?: string } {
    const failedOrCancelled = input.outcome?.cancelled === true || input.outcome?.failed === true;
    this.#startupActive = false;
    this.#environment.replaceAgentInfo(this.#environment.agentInfo);
    this.#environment.paintSetupAttention();
    this.#renderer.setStartupPhase?.(undefined);
    if ((input.showSuccessMessage || failedOrCancelled) && input.outcome?.message !== undefined) {
      this.#commands.finishCommand({ kind: "result", message: input.outcome.message });
    }
    return failedOrCancelled
      ? {
          initialDraft:
            [input.queued, input.initialDraft].filter(Boolean).join("\n\n") || undefined,
        }
      : { initialDraft: input.initialDraft, prompt: input.queued };
  }

  async #awaitServerReady(serverReady: Promise<void>): Promise<void> {
    try {
      await serverReady;
    } catch (error) {
      if (this.#isStopped()) return;
      this.#serverBootState = "failed";
      this.#serverBootError = error;
      this.#startupActive = false;
      if (this.#startup !== undefined) this.#environment.replaceAgentInfo(undefined);
      this.#renderer.setStartupPhase?.(undefined);
      this.#renderer.renderError?.("Startup failed", this.#formatTransportError(error));
      const queued = this.#takePendingStartupPrompt();
      if (queued !== undefined) {
        this.#renderer.restoreDraft?.(queued, { merge: true, notice: false });
      }
      return;
    }
    if (this.#isStopped()) return;
    const info = await this.#environment.readAgentInfo().catch(() => undefined);
    if (this.#isStopped()) return;
    const normalizedInfo = this.#environment.replaceAgentInfo(info);
    if (
      this.#needsInitialAgentOnboarding(normalizedInfo) &&
      this.#startupOnboarding?.reported !== true
    ) {
      this.#pendingInitialOnboarding = true;
      this.#inputController?.abort();
      return;
    }
    this.#startupActive = false;
    const headerInfo = this.#environment.replaceAgentInfo(info);
    this.#renderer.setStartupPhase?.(undefined);
    if (!this.#onboard || this.#startupOnboarding?.reported === true) {
      await this.#environment.renderSetupIssues(headerInfo);
    }
    if (this.#isStopped()) return;
    this.#environment.paintSetupAttention();
    this.#serverBootState = "ready";
    const queued = this.#takePendingStartupPrompt();
    if (queued !== undefined) this.#submitMessage(queued);
  }

  async #runInitialAgentOnboarding(title: string): Promise<PromptCommandOutcome | undefined> {
    let outcome: PromptCommandOutcome | undefined;
    if (this.#startupOnboarding === undefined) {
      this.#onOnboardingStep?.({ flow: "onboarding", step: "model_provider" });
      outcome = await this.#commands.executeExtension(
        { type: "extension", name: "login", argument: "" },
        title,
        { trigger: "startup", initialModelStep: "provider" },
      );
    } else if (this.#startupOnboarding.reported === true) {
      return undefined;
    } else {
      const pending = this.#startupOnboarding.outcome;
      outcome = pending && (await this.#commands.settleOutcome(pending));
    }
    if (!outcome?.cancelled && outcome?.failed !== true) {
      this.#onOnboardingStep?.({ flow: "onboarding", step: "connection_ready" });
    }
    this.#onOnboardingTerminal?.({
      flow: "onboarding",
      step: "model_provider",
      result: outcome?.cancelled ? "cancelled" : outcome?.failed === true ? "error" : "completed",
    });
    return outcome;
  }

  #needsInitialAgentOnboarding(info: AgentInfoResult | undefined): boolean {
    return (
      (this.#onboard ||
        (info?.agent.model.endpoint?.kind === "gateway" && !info.agent.model.endpoint.connected)) &&
      this.#appRoot !== undefined &&
      this.#promptCommandHandler !== undefined &&
      this.#renderer.setupFlow !== undefined
    );
  }

  #reportBeforeFirstPaint(): void {
    const report = this.#onBootProgress;
    this.#onBootProgress = undefined;
    report?.({ type: "before-first-paint" });
  }

  #enqueuePendingStartupMessage(message: string): boolean {
    if (!this.#pendingStartupMessages.enqueue(message)) return false;
    this.#renderer.setQueuedMessages?.(this.#pendingStartupMessages.view().messages);
    return true;
  }

  #takePendingStartupPrompt(): string | undefined {
    const queued = coalesceQueuedMessages(this.#pendingStartupMessages.take());
    this.#renderer.setQueuedMessages?.([]);
    return queued;
  }

  #isStopped(): boolean {
    return this.#disposed || this.#lifecycle?.signal.aborted === true;
  }

  #submitMessage(message: string): void {
    const snapshot = this.#store.snapshot;
    const steering = hasOpenTurn(snapshot);
    const sent: { text: string; deliveryId?: string } = { text: message };
    this.#sentMessage = sent;
    if (!steering) this.#cancelRequested = false;
    const input: SendTurnPayload = steering
      ? { message, turnPolicy: "steer" }
      : snapshot.session === undefined
        ? { message }
        : { message, turnPolicy: "queue" };
    void this.#store
      .send(input)
      .then(({ deliveryId }) => {
        sent.deliveryId = deliveryId;
        if (!this.#disposed) this.#restoreCancelledMessage(this.#store.snapshot);
      })
      .catch((error: unknown) => {
        if (this.#disposed || isAbortError(error)) return;
        this.#renderSendError(steering ? "Steering failed" : "Error", error);
      });
  }

  async #prepareSend(input: SendTurnPayload): Promise<SendTurnPayload> {
    if (input.turnPolicy === "steer") return input;
    if (input.message !== undefined) this.#renderer.flushDelayedDevBuildErrors?.();
    return input;
  }

  #focusChildSession(agentId: string): void {
    if (this.#focusedChild?.id === agentId) return;
    this.#disposeFocusedChild();
    if (agentId === ROOT_AGENT_ID || this.#client === undefined || this.#disposed) return;
    const store = new SessionStore({
      client: this.#client,
      followAgents: true,
      initialSession: { sessionId: agentId, streamIndex: 0 },
    });
    const emit = () => {
      if (this.#disposed || this.#focusedChild?.id !== agentId) return;
      const snapshot = store.snapshot;
      if (snapshot.status === "resuming") return;
      if (snapshot.events.length === 0 && snapshot.error !== undefined) return;
      const data = tuiSessionData(snapshot);
      this.#renderer.setFocusedChildView?.(
        agentId,
        conversationView(
          snapshot,
          data,
          this.#appRoot === undefined ? undefined : localFailureHint,
        ),
      );
    };
    const unsubscribe = store.subscribe(emit);
    this.#focusedChild = { id: agentId, store, unsubscribe };
    attachSessionStore(store);
    void store.resume().catch(() => {});
  }

  #disposeFocusedChild(): void {
    const focused = this.#focusedChild;
    if (focused === undefined) return;
    this.#focusedChild = undefined;
    focused.unsubscribe();
    detachSessionStore(focused.store);
    this.#renderer.setFocusedChildView?.(focused.id, undefined);
  }

  #submitChildMessage(agentId: string, message: string): void {
    const client = this.#client;
    if (client === undefined) return;
    const node = this.#agentTree.find((candidate) => candidate.id === agentId);
    const focusedStore = this.#focusedChild?.id === agentId ? this.#focusedChild.store : undefined;
    const turnPolicy =
      focusedStore !== undefined
        ? hasOpenTurn(focusedStore.snapshot)
          ? "steer"
          : "queue"
        : node?.status === "working"
          ? "steer"
          : "queue";
    void client.sessions
      .attach(agentId)
      .send(message, { turnPolicy })
      .catch((error: unknown) => {
        if (this.#disposed || isAbortError(error)) return;
        if (error instanceof ClientError && (error.status === 403 || error.status === 404)) {
          this.#readOnlyChildIds.add(agentId);
          this.#pushAgentTree(this.#store.snapshot);
          if (this.#focusedChild?.id === agentId) {
            this.#renderer.restoreDraft?.(message, { notice: false });
          }
          this.#renderer.renderNotice?.(
            `Direct input is not available for ${node?.name ?? agentId}; switched to read-only.`,
          );
          return;
        }
        this.#renderSendError("Error", error);
      });
  }

  #pushAgentTree(snapshot: SessionStoreSnapshot): void {
    this.#agentTree = buildAgentTree(snapshot, {
      rootName: this.#environment.agentInfo?.agent.name ?? this.#name,
      canWriteChild: this.#client !== undefined,
      readOnlyIds: this.#readOnlyChildIds,
      closedIds: this.#closedChildIds,
    });
    this.#renderer.setAgentTree?.(this.#agentTree);
  }

  #renderSnapshot(): void {
    const snapshot = this.#store.snapshot;
    if (snapshot.status === "resuming") {
      if (!this.#renderedResuming) {
        this.#renderedResuming = true;
        this.#flushSnapshot(snapshot);
      }
      return;
    }
    this.#renderedResuming = false;
    this.#flushSnapshot(snapshot);
  }

  #flushSnapshot(snapshot: SessionStoreSnapshot): void {
    if (snapshot.status !== "resuming") this.#pushAgentTree(snapshot);
    const data = tuiSessionData(snapshot);
    this.#renderer.renderConversation?.(
      conversationView(snapshot, data, this.#appRoot === undefined ? undefined : localFailureHint),
    );
    if (this.#observers.markReportedError(snapshot.error) && !data.sessionFailed) {
      if (!this.#renderStrandedSession(snapshot.error)) {
        this.#remoteConnection?.reportFailure(snapshot.error);
        this.#renderer.renderError?.("Error", this.#formatTransportError(snapshot.error));
      }
    }
    this.#observers.recordFailures(data.failures);
    this.#observers.recordAgentToolFailures(snapshot);
    this.#reportFirstResponse(snapshot);
    this.#observers.queueRegistryHandoffs(snapshot);
    this.#restoreCancelledMessage(snapshot);
    if (
      data.sessionFailed ||
      this.#hitl.answerable(snapshot.view).length > 0 ||
      (!isWorking(snapshot.status) && this.#observers.hasPendingRegistrySetups)
    ) {
      this.#inputController?.abort();
    }
  }

  #restoreCancelledMessage(conversation: ConversationState): void {
    const sent = this.#sentMessage;
    if (sent?.deliveryId === undefined) return;
    const turnId = delivery(conversation.view, sent.deliveryId)?.turnId;
    if (turnId === undefined) return;
    const turn = readTurn(conversation.view, turnId);
    if (turn === undefined || turn.status === "running") return;
    this.#sentMessage = undefined;
    if (
      turn.outcome === "cancelled" &&
      !this.#cancelRequested &&
      failure(conversation.view, turnId) === undefined
    ) {
      this.#renderer.restoreDraft?.(sent.text);
    }
  }

  #renderSendError(title: string, error: unknown): void {
    if (this.#renderStrandedSession(error)) return;
    this.#renderer.renderError?.(title, this.#formatTransportError(error));
  }

  #renderStrandedSession(error: unknown): boolean {
    const notice = formatStrandedSessionNotice(error, {
      localServer: this.#appRoot !== undefined,
      sessionId: this.#store.snapshot.session?.sessionId,
    });
    if (notice === undefined) return false;
    this.#renderer.renderError?.("Session stranded", notice);
    return true;
  }

  #reportFirstResponse(conversation: ConversationState): void {
    if (!this.#onboard || this.#reportedFirstResponse) return;
    const responded = conversation.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.parts.some((part) => part.type === "text" && part.text.length > 0),
    );
    if (!responded) return;
    this.#reportedFirstResponse = true;
    this.#onOnboardingStep?.({ flow: "onboarding", step: "first_response" });
  }

  #replaceSession(notice?: string): void {
    if (this.#renderer.renderSessionBoundary !== undefined) {
      this.#renderer.renderSessionBoundary();
    } else if (notice === undefined) {
      this.#renderer.renderNotice?.(
        "Session ended — started a new session. Earlier context was cleared.",
      );
    }
    if (notice !== undefined) this.#renderer.renderNotice?.(notice);
    this.#resetConversation();
  }

  #resetConversation(): void {
    this.#store.newSession();
    this.#clearRunnerState();
  }

  #clearRunnerState(): void {
    this.#disposeFocusedChild();
    this.#readOnlyChildIds.clear();
    this.#closedChildIds.clear();
    this.#agentTree = [];
    this.#hitl.reset();
    this.#observers.reset();
  }

  #closeChildSession(agentId: string): void {
    const client = this.#client;
    if (client === undefined || agentId === ROOT_AGENT_ID) return;
    if (this.#focusedChild?.id === agentId) this.#disposeFocusedChild();
    this.#closedChildIds.add(agentId);
    this.#pushAgentTree(this.#store.snapshot);
    void client.sessions
      .attach(agentId)
      .end({ reason: "Closed from TUI" })
      .catch((error: unknown) => {
        if (this.#disposed || isAbortError(error)) return;
        this.#closedChildIds.delete(agentId);
        this.#pushAgentTree(this.#store.snapshot);
        this.#renderer.renderNotice?.(`Couldn't close the subagent: ${toErrorMessage(error)}`);
      });
  }

  #cancelTurn(agentId?: string): void {
    if (agentId !== undefined && agentId !== ROOT_AGENT_ID && this.#client !== undefined) {
      const focusedStore =
        this.#focusedChild?.id === agentId ? this.#focusedChild.store : undefined;
      const cancelPromise =
        focusedStore !== undefined
          ? focusedStore.cancel()
          : this.#client.sessions.attach(agentId).cancel();
      void cancelPromise.catch((error: unknown) => {
        this.#renderer.clearCancelRequested?.(agentId);
        this.#renderer.renderNotice?.(`Couldn't cancel the turn: ${toErrorMessage(error)}`);
      });
      return;
    }
    this.#cancelRequested = true;
    void this.#store.cancel().catch((error: unknown) => {
      this.#cancelRequested = false;
      this.#renderer.clearCancelRequested?.(ROOT_AGENT_ID);
      this.#renderer.renderNotice?.(`Couldn't cancel the turn: ${toErrorMessage(error)}`);
    });
  }

  async #readInput(options: AgentTUISessionOptions): Promise<AgentTUIInput | undefined> {
    if (!this.#renderer.readInput) {
      throw new Error("The renderer does not support prompt input.");
    }
    const controller = new AbortController();
    this.#inputController = controller;
    try {
      const input = await this.#renderer.readInput({ ...options, signal: controller.signal });
      if (input === undefined && !controller.signal.aborted) throw interruptedError();
      return input;
    } finally {
      if (this.#inputController === controller) this.#inputController = undefined;
    }
  }
}

function createRenderer(options: EveTUIRunnerOptions): AgentTUIRenderer {
  if (options.renderer) return options.renderer;
  return new TerminalRenderer({
    tools: options.tools,
    reasoning: options.reasoning,
    subagents: options.subagents,
    connectionAuth: options.connectionAuth,
    assistantResponseStats: options.assistantResponseStats,
    contextSize: options.contextSize,
    logs: options.logs,
    availablePromptCommands: options.availablePromptCommands,
    argumentSuggestions: options.argumentSuggestions,
    input: options.userInput,
    output: options.screen,
    diagnostics: options.diagnostics,
    onExitRequest: options.lifecycle?.requestStop,
  });
}
