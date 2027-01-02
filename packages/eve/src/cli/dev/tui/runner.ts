import type { EveCliSetupStepEvent, EveCliSetupTerminalEvent } from "#cli/telemetry/index.js";
import type { ConversationState, FollowAgents } from "#client/conversation-state.js";
import type { AgentInfoResult, Client } from "#client/index.js";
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
import {
  composeTui,
  type ComposedTui,
  type TuiCommand,
  type TuiContext,
  type TuiDefinition,
} from "./core/define-tui.js";
import { createTheme } from "./terminal/theme.js";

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
  store?: SessionStore;
  initialSessionId?: string;
  session?: SessionHandle;
  createSession?: () => Promise<SessionHandle>;
  readAgentInfo?: () => Promise<AgentInfoResult | undefined>;
  serverReady?: Promise<void>;
  renderer?: AgentTUIRenderer;
  screen?: TerminalOutput;
  userInput?: TerminalInput;
  color?: boolean;
  unicode?: boolean;
  renderMarkdown?: boolean;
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
  tui?: TuiDefinition;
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
  readonly #ownsStore: boolean;
  readonly #renderer: AgentTUIRenderer;
  readonly #hitl: HitlAdapter;
  readonly #observers: SessionObservers;
  readonly #composedTui?: ComposedTui;
  readonly #tuiContext?: TuiContext;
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
  #renderedResuming = false;
  #resumeTask?: Promise<void>;
  readonly #endedTasks = new Set<string>();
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

    this.#composedTui = options.tui === undefined ? undefined : composeTui(options.tui);
    this.#renderer = createRenderer(options, this.#composedTui);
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

    const followAgents: FollowAgents = (child) =>
      child.depth > 1 || !("taskId" in child.owner) || !this.#endedTasks.has(child.owner.taskId);

    if (options.store !== undefined) {
      this.#store = options.store;
      this.#ownsStore = false;
    } else if (options.session !== undefined || options.createSession !== undefined) {
      this.#store = createSessionHandleStore({
        createSession: options.createSession,
        followAgents,
        session: options.session,
      });
      this.#ownsStore = true;
    } else {
      this.#store = new SessionStore({
        client: options.client,
        followAgents,
        ...(options.initialSessionId !== undefined && {
          initialSession: { sessionId: options.initialSessionId, streamIndex: 0 },
        }),
      });
      this.#ownsStore = true;
    }
    this.#store.setCallbacks({
      onEvent: (event) => {
        if (event.type === "task.ended") this.#endedTasks.add(event.data.taskId);
        else if (event.type === "task.started") this.#endedTasks.delete(event.data.taskId);
        this.#observers.recordEvent(event, () => this.#store.snapshot.view);
        if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
          this.#composedTui.onEvent({ type: "stream-event", event }, this.#tuiContext);
        }
      },
      onSessionChange: (session) => {
        if (session !== undefined) this.#renderer.setSessionId?.(session.sessionId);
        if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
          this.#composedTui.onEvent(
            { type: "session-change", sessionId: session?.sessionId },
            this.#tuiContext,
          );
        }
      },
      prepareSend: (input) => this.#prepareSend(input),
    });

    if (this.#composedTui !== undefined) {
      const terminalRenderer =
        this.#renderer instanceof TerminalRenderer ? this.#renderer : undefined;
      const fallbackTheme = createTheme({
        color: options.color ?? true,
        unicode: options.unicode ?? true,
      });
      const ctx: TuiContext = {
        store: this.#store,
        client: this.#client,
        theme: terminalRenderer?.theme ?? fallbackTheme,
        width: () =>
          terminalRenderer?.width() ??
          Math.max(20, options.screen?.columns || process.stdout.columns || 80),
        height: () =>
          terminalRenderer?.height() ??
          Math.max(8, options.screen?.rows || process.stdout.rows || 24),
        requestRender: () => terminalRenderer?.requestRender(),
        notify: (text) => this.#renderer.renderNotice?.(text),
        pushBlock: (block) => terminalRenderer?.pushCustomBlock(block),
        upsertBlock: (block) => terminalRenderer?.upsertCustomBlock(block),
        removeBlock: (id) => terminalRenderer?.removeCustomBlock(id),
        getDraft: () => terminalRenderer?.getDraftText() ?? "",
        setDraft: (text) => this.#renderer.restoreDraft?.(text, { notice: false }),
        setAgentHeader: (header) => this.#renderer.renderAgentHeader?.(header),
        setStartupPhase: (phase) => this.#renderer.setStartupPhase?.(phase),
        pushOverlay: (overlay) => terminalRenderer?.pushOverlay(overlay) ?? { close: () => {} },
        enterAltScreen: (view) => terminalRenderer?.enterAltScreen(view) ?? { close: () => {} },
        askApproval: async (request) =>
          this.#renderer.readToolApproval?.(request) ?? { approved: false },
        askQuestion: async (question) => this.#renderer.readInputQuestion?.(question),
        withExclusiveTerminal: async (task) =>
          options.withExclusiveTerminal !== undefined
            ? options.withExclusiveTerminal(task)
            : task(),
        submit: (text) => this.#submitMessage(text),
        cancel: () => this.#cancelTurn(),
        resetSession: () => this.#resetConversation(),
        exit: () => {
          this.#lifecycle?.requestStop();
          this.#renderer.requestInterrupt?.();
        },
        commands: () => this.#composedTui!.commands,
      };
      this.#tuiContext = ctx;
      terminalRenderer?.bindTuiContext(ctx);
    }

    this.#commands = new CommandRouter({
      appRoot: options.appRoot,
      store: this.#store,
      renderer: this.#renderer,
      lifecycle: options.lifecycle,
      promptCommandHandler: options.promptCommandHandler,
      availablePromptCommands:
        this.#renderer instanceof TerminalRenderer
          ? this.#renderer.resolvedPromptCommands
          : (options.availablePromptCommands ?? PROMPT_COMMANDS),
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

  get store(): SessionStore {
    return this.#store;
  }

  get context(): TuiContext | undefined {
    return this.#tuiContext;
  }

  stop(): void {
    this.#renderer.requestInterrupt?.();
    this.#inputController?.abort();
  }

  async run(): Promise<void> {
    const onStop = () => this.#renderer.requestInterrupt?.();
    if (this.#lifecycle?.signal.aborted === true) onStop();
    else this.#lifecycle?.signal.addEventListener("abort", onStop, { once: true });
    const unsubscribe = this.#store.subscribe(() => this.#renderSnapshot());
    if (this.#ownsStore) attachSessionStore(this.#store);
    try {
      await this.#run();
    } catch (error) {
      if (!isInterruptedError(error)) throw error;
    } finally {
      this.#lifecycle?.signal.removeEventListener("abort", onStop);
      this.#disposed = true;
      this.#inputController?.abort();
      unsubscribe();
      if (this.#ownsStore) detachSessionStore(this.#store);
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
          this.#cancelTurn();
          continue;
        }
        if (input.type === "interrupt") {
          if (this.#store.snapshot.status === "resuming") continue;
          this.#replaceSession(
            "Stopped following the turn and started a new session. Earlier context was cleared; the interrupted turn may still be running on the server.",
          );
          continue;
        }
        prompt = input.text;
      }
      const text = prompt;
      prompt = undefined;
      if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
        const customCmd = matchTuiCommand(text, this.#composedTui.commands);
        if (customCmd !== undefined) {
          try {
            const outcome = await customCmd.command.run(customCmd.argument, this.#tuiContext);
            if (outcome?.failed === true) {
              this.#commands.finishCommand({ kind: "dismiss" });
              this.#renderer.renderError?.(
                `/${customCmd.name} failed`,
                outcome.message ?? outcome.summary ?? "Command failed",
              );
            } else if (outcome?.summary !== undefined || outcome?.message !== undefined) {
              this.#commands.finishCommand({
                kind: "result",
                ...(outcome.summary !== undefined && { summary: outcome.summary }),
                ...(outcome.message !== undefined && { message: outcome.message }),
              });
            } else {
              this.#commands.finishCommand({ kind: "dismiss" });
            }
            if (outcome?.exit === true) return;
            if (outcome?.draft !== undefined) initialDraft = outcome.draft;
          } catch (error) {
            if (isInterruptedError(error)) throw error;
            this.#commands.finishCommand({ kind: "dismiss" });
            this.#renderer.renderError?.(`/${customCmd.name} failed`, toErrorMessage(error));
          }
          continue;
        }
      }
      const command = parsePromptCommand(text);
      if (command !== null) {
        const builtinName = command.type === "extension" ? command.name : command.type;
        if (this.#composedTui?.disabledCommands.has(builtinName) === true) {
          this.#commands.finishCommand({ kind: "dismiss" });
          this.#renderer.renderNotice?.(
            this.#remoteConnection !== undefined
              ? `/${builtinName} needs eve dev running the local server (it is not available when connected to a remote agent).`
              : `/${builtinName} is not available in this session.`,
          );
          continue;
        }
      }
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
    const superseded = () => this.#store.snapshot.session?.sessionId !== this.#initialSessionId;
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
      if (this.#isStopped() || superseded()) {
        return !this.#isStopped();
      }
      await this.#store.resume();
      if (this.#isStopped() || superseded()) return !this.#isStopped();
      if (this.#initialSessionId !== undefined) {
        this.#renderer.setSessionId?.(this.#initialSessionId);
      }
      return true;
    } catch (error) {
      if (this.#isStopped() || isAbortError(error)) return false;
      if (superseded()) return true;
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
    let next = input;
    if (next.turnPolicy !== "steer" && next.message !== undefined) {
      this.#renderer.flushDelayedDevBuildErrors?.();
    }
    if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
      next = await this.#composedTui.prepareSend(
        { payload: next, ctx: this.#tuiContext },
        async (payload) => payload,
      );
    }
    return next;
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
    this.#endedTasks.clear();
    this.#hitl.reset();
    this.#observers.reset();
  }

  #cancelTurn(): void {
    if (this.#store.snapshot.status === "resuming") return;
    this.#cancelRequested = true;
    void this.#store.cancel().catch((error: unknown) => {
      this.#cancelRequested = false;
      this.#renderer.clearCancelRequested?.();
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

function createRenderer(
  options: EveTUIRunnerOptions,
  composedTui: ComposedTui | undefined,
): AgentTUIRenderer {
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
    color: options.color,
    unicode: options.unicode,
    renderMarkdown: options.renderMarkdown,
    diagnostics: options.diagnostics,
    composedTui,
    onExitRequest: options.lifecycle?.requestStop,
  });
}

function matchTuiCommand(
  raw: string,
  commands: ReadonlyMap<string, TuiCommand>,
): { readonly name: string; readonly command: TuiCommand; readonly argument: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const body = trimmed.slice(1);
  if (body.length === 0) return undefined;
  const space = body.search(/\s/u);
  const token = space < 0 ? body : body.slice(0, space);
  const argument = space < 0 ? "" : body.slice(space + 1).trim();
  const direct = commands.get(token);
  if (direct !== undefined) return { name: token, command: direct, argument };
  for (const [name, command] of commands.entries()) {
    if (command.aliases?.includes(token)) return { name, command, argument };
  }
  return undefined;
}
