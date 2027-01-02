import { eveVersionTag } from "#cli/banner.js";
import { clipVisible, stripTerminalControls } from "#shared/terminal-text.js";

import type { DevDiagnostics } from "../diagnostics.js";
import { buildAgentHeader } from "./session/agent-header.js";
import {
  composeTui,
  type ComposedTui,
  type TuiAltScreenView,
  type TuiCommand,
  type TuiContext,
  type TuiDefinition,
  type TuiOverlay,
  type TuiOverlayHandle,
  type TuiRenderContext,
} from "./core/define-tui.js";
import { BlockStream } from "./transcript/block-stream.js";
import type { Block, DisplayBlock } from "./transcript/block-types.js";
import { leadsWithGap, renderBlockLines, type PreviousBlock } from "./transcript/blocks.js";
import { copyTextToClipboard } from "./terminal/clipboard.js";
import type {
  AgentTUIAgentHeader,
  AgentTUIInput,
  AgentTUIInputContext,
  AgentTUIInputQuestion,
  AgentTUIInputQuestionResponse,
  AgentTUIRenderer,
  AgentTUISessionOptions,
  AgentTUIToolApprovalRequest,
  AgentTUIToolApprovalResponse,
  CommandPresentation,
  TerminalInput,
  TerminalOutput,
} from "./contracts.js";
import type { AgentTUIConversationView, TokenUsage } from "./transcript/conversation-view.js";
import { interruptedError } from "./session/errors.js";
import type { renderTransientDrawer } from "./modals/flow-drawer.js";
import {
  progressPulseGlyph,
  renderFooter,
  turnStatsBody,
  type StartupPhase,
} from "./session/footer.js";
import {
  runCommandPickerModal,
  runInfoPanelModal,
  runInputQuestionModal,
  runToolApprovalModal,
  type ModalContext,
} from "./modals/hitl-modals.js";
import { BACKGROUND_COLOR_QUERY, stripPromptControlCharacters } from "./terminal/key-stream.js";
import {
  deleteForward,
  EMPTY_LINE,
  KillRing,
  lineOf,
  movePromptLine,
  promptInputBudget,
  PromptHistory,
  type LineState,
} from "./terminal/line-editor.js";
import { LogCapture } from "./session/log-capture.js";
import { detectMarkdownRendering } from "./terminal/markdown.js";
import { MessageQueue } from "./composer/message-queue.js";
import {
  parsePromptCommand,
  PROMPT_COMMANDS,
  type PromptCommandSpec,
} from "./composer/prompt-commands.js";
import { initialPromptPlaceholder } from "./composer/prompt-placeholder.js";
import { inputContextLabel } from "./modals/question-panel.js";
import type { RemoteConnectionSnapshot } from "./session/remote-connection-types.js";
import type { SetupFlowRenderer } from "./setup/setup-flow.js";
import { SetupFlowHost } from "./setup/setup-flow-host.js";
import { TerminalHost, type KeyConsumerHandle } from "./terminal/terminal-host.js";
import {
  ProgramStatusReporter,
  supportsProgramStatus,
  type ProgramStatusReport,
} from "./terminal/program-status.js";
import { createTheme, detectUnicode, type Theme } from "./terminal/theme.js";
import {
  TraceViewerSession,
  type TraceViewerOpenOptions,
  type TraceViewerRenderer,
} from "./traces/trace-viewer-session.js";
import { turnActivity, type TranscriptOptions } from "./transcript/transcript.js";
import { renderTaskPanelRows } from "./transcript/task-activity.js";
import { TurnClock } from "./session/turn-clock.js";
import {
  TypeaheadController,
  type ArgumentSuggestionProvider,
} from "./composer/typeahead-controller.js";
import type {
  AssistantResponseStatsMode,
  LogDisplayMode,
  SubagentDisplayMode,
  TerminalPartDisplayMode,
} from "./types.js";
import type { VercelStatusSnapshot } from "./session/vercel-status.js";

export type { TerminalInput, TerminalOutput } from "./contracts.js";

type TerminalRendererOptions = {
  input?: TerminalInput;
  output?: TerminalOutput;
  tools?: TerminalPartDisplayMode;
  reasoning?: TerminalPartDisplayMode;
  subagents?: SubagentDisplayMode;
  connectionAuth?: TerminalPartDisplayMode;
  assistantResponseStats?: AssistantResponseStatsMode;
  contextSize?: number;
  captureForeignOutput?: boolean;
  logs?: LogDisplayMode;
  color?: boolean;
  unicode?: boolean;
  renderMarkdown?: boolean;
  diagnostics?: DevDiagnostics;
  availablePromptCommands?: readonly PromptCommandSpec[];
  argumentSuggestions?: ArgumentSuggestionProvider;
  tui?: TuiDefinition;
  composedTui?: ComposedTui;
  onExitRequest?: () => void;
};

const DEFAULT_ASSISTANT_RESPONSE_STATS: AssistantResponseStatsMode = "tokensPerSecond";
const TURN_STATS_MIN_DURATION_MS = 10_000;
const TURN_STATS_MIN_INPUT_TOKENS = 20_000;

export class TerminalRenderer implements AgentTUIRenderer {
  readonly #host: TerminalHost;
  readonly #programStatus: ProgramStatusReporter;
  readonly #blocks = new BlockStream();
  readonly #logCapture: LogCapture;
  readonly #typeahead: TypeaheadController;
  readonly #setupFlowHost: SetupFlowHost;
  readonly #theme: Theme;
  readonly #renderMarkdown: boolean;
  readonly #tools: TerminalPartDisplayMode;
  readonly #reasoning: TerminalPartDisplayMode;
  readonly #subagents: SubagentDisplayMode;
  readonly #connectionAuth: TerminalPartDisplayMode;
  readonly #assistantResponseStats: AssistantResponseStatsMode;
  readonly #diagnostics?: DevDiagnostics;
  readonly #contextSize?: number;
  readonly #onExitRequest?: () => void;
  readonly #composedTui?: ComposedTui;
  readonly #resolvedCommands: readonly PromptCommandSpec[];
  readonly #customOverlays: Array<{
    readonly overlay: TuiOverlay;
    readonly keyHandle: KeyConsumerHandle;
  }> = [];
  readonly #customAltViews: Array<{
    readonly view: TuiAltScreenView;
    readonly keyHandle: KeyConsumerHandle;
  }> = [];
  #tuiContext?: TuiContext;

  readonly #promptHistory = new PromptHistory();
  readonly #killRing = new KillRing();
  readonly #turnClock = new TurnClock();
  readonly #startupQueue = new MessageQueue();

  #view?: AgentTUIConversationView;
  #agentHeader?: AgentTUIAgentHeader;
  #initialPromptPlaceholder = "Send a message…";
  #subagentNames?: readonly string[];
  #startupPhase?: StartupPhase;
  #startupEditor?: LineState;
  #startupKeyHandle?: KeyConsumerHandle;
  #startupStartedAt = 0;
  #startupHeader?: { readonly name: string };
  #startupPreamble: readonly string[] = [];

  #vercelStatus?: VercelStatusSnapshot;
  #remoteConnection?: RemoteConnectionSnapshot;
  #inputText = "";
  #inputCursor = 0;
  #inputActive = false;
  #promptPlaceholderActive = false;
  #hasUserMessage = false;
  #lastTurnStats?: { elapsedMs: number } & TokenUsage;
  #draft: LineState = EMPTY_LINE;
  #applyDraft?: (next: LineState) => void;
  #cancelRequested = false;
  #rejectActiveReader?: (error: Error) => void;
  #flowlessStatus?: string;
  #setupAttention?: string;
  #title = "eve";
  #sessionId?: string;
  #partingLinePrinted = false;
  #handingOff = false;
  #frameKept = false;
  #composerPending = false;
  #paintDeferred = false;
  #exitRequested = false;
  #exitArmed = false;
  #activityPulseStartedAtMs = Date.now();
  #painting = false;
  #paintAgain = false;

  #hitlDrawer?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  #blockedStatus?: ProgramStatusReport;
  #settledStatus?: { readonly state: "done" | "error"; readonly msg?: string };
  #transientPanel?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  #transientPanelClose?: () => void;
  #traceView?: TraceViewerSession;
  #traceViewClose?: () => void;
  #traceViewKeyHandle?: KeyConsumerHandle;

  readonly setupFlow: SetupFlowRenderer;
  readonly traceViewer: TraceViewerRenderer = {
    open: (options) => this.#openTraceViewer(options),
  };

  constructor(options?: TerminalRendererOptions) {
    const input = options?.input ?? process.stdin;
    const output = options?.output ?? process.stdout;
    this.#theme = createTheme({
      color: options?.color ?? true,
      unicode: options?.unicode ?? detectUnicode(),
    });
    this.#renderMarkdown = options?.renderMarkdown ?? detectMarkdownRendering();
    this.#tools = options?.tools ?? "auto-collapsed";
    this.#reasoning = options?.reasoning ?? "auto-collapsed";
    this.#subagents = options?.subagents ?? "collapsed";
    this.#connectionAuth = options?.connectionAuth ?? "full";
    this.#assistantResponseStats =
      options?.assistantResponseStats ?? DEFAULT_ASSISTANT_RESPONSE_STATS;
    this.#contextSize = options?.contextSize;
    this.#diagnostics = options?.diagnostics;
    this.#onExitRequest = options?.onExitRequest;
    this.#composedTui =
      options?.composedTui ?? (options?.tui === undefined ? undefined : composeTui(options.tui));

    this.#programStatus = new ProgramStatusReporter(
      output.write.bind(output),
      Boolean(output.isTTY) && supportsProgramStatus(),
    );

    this.#host = new TerminalHost(input, output, {
      onPaint: () => this.#paint(),
      onKey: (key) => {
        this.#killRing.interruptYank(key);
        this.#acknowledgeSettledStatus();
      },
      onBackgroundColor: (background) => this.#traceView?.setTerminalBackground(background),
      onProcessExit: () => this.#programStatus.clear(),
    });

    this.#logCapture = new LogCapture({
      captureForeignOutput: options?.captureForeignOutput ?? output === process.stdout,
      initialLogs: options?.logs ?? "error",
      diagnostics: options?.diagnostics,
      pushBlock: (block) => this.#pushBlock(block),
      getBlock: (id) => this.#blocks.getBlock(id),
      onPaint: () => this.#paint(),
      onModeChanged: () => {
        this.#blocks.rebuildCommitted(
          this.#host.width(),
          (block) => this.#logCapture.isHiddenLog(block),
          (block, width, previous) => this.#renderBlock(block, width, previous),
        );
        if (this.#host.isInteractive) this.#replayTranscript();
      },
    });

    this.#resolvedCommands = mergePromptCommands(
      options?.availablePromptCommands ?? PROMPT_COMMANDS,
      this.#composedTui,
    );
    const dynamicCommands = new Set<string>();
    if (this.#composedTui !== undefined) {
      for (const [name, cmd] of this.#composedTui.commands.entries()) {
        if (cmd.suggest !== undefined) dynamicCommands.add(name);
      }
    }
    const baseProvider = options?.argumentSuggestions;
    const provider: ArgumentSuggestionProvider | undefined =
      this.#composedTui !== undefined
        ? async (commandName, argument = "") => {
            const custom = this.#composedTui!.commands.get(commandName);
            if (custom?.suggest !== undefined && this.#tuiContext !== undefined) {
              return await custom.suggest(argument, this.#tuiContext);
            }
            if (baseProvider !== undefined) {
              return await baseProvider(commandName, argument);
            }
            return [];
          }
        : baseProvider;

    this.#typeahead = new TypeaheadController({
      commands: this.#resolvedCommands,
      provider,
      dynamicCommands,
      onUpdate: () => this.#paint(),
    });

    this.#setupFlowHost = new SetupFlowHost({
      host: this.#host,
      theme: this.#theme,
      killRing: this.#killRing,
      ensureStarted: () => this.#start(),
      paint: () => this.#paint(),
      pushBlock: (block) => this.#pushBlock(block),
      setInputActive: (active) => {
        this.#inputActive = active;
      },
      isInputActive: () => this.#inputActive,
      isWorking: () => this.#view?.working === true,
      hasStartupEditor: () => this.#startupEditor !== undefined,
      resumeStartupDraft: () => this.#resumeStartupDraft(),
      stopTickerIfIdle: () => this.#stopTicker(),
      onRequestExit: () => this.#requestExit(),
      setFlowlessStatus: (text) => {
        if (text === undefined) {
          this.#flowlessStatus = undefined;
          this.#stopTicker();
          this.#paint();
          return;
        }
        this.#start();
        this.#activityPulseStartedAtMs = Date.now();
        this.#host.startTicker();
        this.#flowlessStatus = text;
        this.#paint();
      },
    });
    this.setupFlow = this.#setupFlowHost.renderer;
  }

  setStartupPhase(phase: StartupPhase | undefined): void {
    this.#startupPhase = phase;
    if (phase === undefined) {
      this.#stopTicker();
    } else {
      if (this.#startupStartedAt === 0) this.#startupStartedAt = Date.now();
      this.#host.startTicker();
    }
    this.#paint();
  }

  setQueuedMessages(messages: readonly string[]): void {
    this.#startupQueue.take();
    for (const message of messages) this.#startupQueue.enqueue(message);
    this.#paint();
  }

  renderAgentHeader(options: AgentTUIAgentHeader): void {
    this.#startupHeader = undefined;
    this.#title = options.name;
    this.#agentHeader = options;
    this.#subagentNames = options.info?.subagents.local.map((subagent) => subagent.name);
    this.#initialPromptPlaceholder = initialPromptPlaceholder(
      options.info,
      options.localDevelopment === true,
    );
    this.#start();
    this.#blocks.recordAgentHeader(this.#renderAgentHeaderRows(), (block) =>
      this.#beforePushBlock(block),
    );
    this.#paint();
  }

  beginStartupDraft(options: {
    initialDraft?: string;
    queued?: readonly string[];
    title: string;
    phase?: "installing" | "starting";
    preamble?: readonly string[];
  }): void {
    for (const message of options.queued ?? []) this.#startupQueue.enqueue(message);
    this.#start({ title: options.title });
    this.#inputActive = true;
    this.#promptPlaceholderActive = true;
    this.#startupPhase = options.phase ?? "starting";
    this.#startupPreamble = options.preamble ?? [];
    this.#startupHeader = { name: options.title };
    this.#startupStartedAt = Date.now();
    let editor = lineOf(stripPromptControlCharacters(options.initialDraft ?? ""));
    this.#startupEditor = editor;
    this.#syncInput(editor);
    this.#host.startCaretBlink();
    this.#host.startTicker();
    this.#paint();

    const apply = (next: LineState) => {
      editor = next;
      this.#startupEditor = next;
      this.#host.showCaret();
      this.#syncInput(editor);
      this.#paint();
    };
    this.#startupKeyHandle?.release();
    this.#startupKeyHandle = this.#host.pushKeyConsumer((key) => {
      if (key.type === "escape" && this.#setupFlowHost.fireInterrupt("escape")) return;
      if (key.type === "ctrl-c" && this.#setupFlowHost.fireInterrupt("ctrl-c")) {
        this.#requestExit();
        return;
      }
      const edited = this.#killRing.apply(editor, key, { multiline: true });
      if (edited !== undefined) {
        apply(edited);
        return;
      }
      if (key.type === "up" || key.type === "down") {
        const moved = movePromptLine(editor, key.type, promptInputBudget(this.#host.width()));
        if (moved !== undefined) apply(moved);
        return;
      }
      if (key.type === "enter" && editor.text.trim().length > 0) {
        if (this.#startupQueue.enqueue(editor.text)) apply(EMPTY_LINE);
        return;
      }
      if (key.type === "ctrl-c") this.#onExitRequest?.();
    });
    this.#resumeStartupDraft();
  }

  finishStartupDraft(): { draft: string; queued: readonly string[] } {
    const result = {
      draft: this.#startupEditor?.text ?? this.#inputText,
      queued: this.#startupQueue.take(),
    };
    this.#startupEditor = undefined;
    this.#startupKeyHandle?.release();
    this.#startupKeyHandle = undefined;
    this.#host.stopCaretBlink();
    this.#inputActive = false;
    this.#promptPlaceholderActive = false;
    if (this.#host.isInteractive) {
      this.#composerPending = true;
      queueMicrotask(() => {
        if (!this.#composerPending) return;
        this.#composerPending = false;
        if (!this.#paintDeferred) return;
        this.#paintDeferred = false;
        this.#paint();
      });
    }
    return result;
  }

  async readInput(options?: AgentTUISessionOptions): Promise<AgentTUIInput | undefined> {
    this.#composerPending = false;
    this.#paintDeferred = false;
    this.#start(options);
    if (this.#view?.working !== true) this.#commitTurnStats();
    this.#inputActive = true;
    this.#promptPlaceholderActive = true;
    this.#exitArmed = false;
    let editor: LineState =
      options?.initialDraft === undefined
        ? this.#draft
        : lineOf(stripPromptControlCharacters(options.initialDraft));
    this.#promptHistory.begin(editor.text);
    this.#syncInput(editor);
    this.#syncTypeahead(editor.text);
    this.#host.startCaretBlink();
    this.#paint();

    return await new Promise((resolve, reject) => {
      const signal = options?.signal;
      let keyHandle: KeyConsumerHandle | undefined;
      const release = () => {
        this.#applyDraft = undefined;
        signal?.removeEventListener("abort", onAbort);
        this.#typeahead.clear();
        this.#inputActive = false;
        this.#host.stopCaretBlink();
        keyHandle?.release();
        keyHandle = undefined;
        this.#paint();
      };
      const finish = (input: AgentTUIInput | undefined) => {
        release();
        resolve(input);
      };
      const onAbort = () => finish(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.#rejectActiveReader = (error) => {
        keyHandle?.release();
        keyHandle = undefined;
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };
      const apply = (next: LineState) => {
        editor = next;
        this.#draft = next;
        this.#host.showCaret();
        this.#syncInput(editor);
        this.#syncTypeahead(next.text);
        this.#paint();
      };
      this.#applyDraft = apply;
      const recall = (entry: string | undefined) => {
        if (entry !== undefined) apply(lineOf(entry));
      };
      const interrupt = () => {
        this.#applyDraft = undefined;
        keyHandle?.release();
        keyHandle = undefined;
        this.#typeahead.clear();
        this.#host.stopCaretBlink();
        this.#stop();
        reject(interruptedError());
      };
      const cancel = () => {
        this.#cancelRequested = true;
        finish({ type: "cancel" });
      };

      keyHandle = this.#host.pushKeyConsumer((key) => {
        if (key.type !== "ctrl-c" && this.#exitArmed) {
          this.#exitArmed = false;
          this.#paint();
        }
        if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
          const consumed = this.#composedTui.onKey(
            {
              key,
              editor,
              modalOpen:
                this.#hitlDrawer !== undefined ||
                this.#transientPanel !== undefined ||
                this.#customOverlays.length > 0 ||
                this.#customAltViews.length > 0,
              ctx: this.#tuiContext,
            },
            () => false,
          );
          if (consumed) {
            this.#paint();
            return;
          }
        }
        const edited = this.#killRing.apply(editor, key, { multiline: true });
        if (edited !== undefined) {
          apply(edited);
          return;
        }
        const working = this.#view?.working === true && this.#view.resuming !== true;
        const cancelling = this.#cancelRequested;
        switch (key.type) {
          case "up":
          case "ctrl-p":
            if (this.#typeahead.move(-1)) {
              this.#paint();
              break;
            }
            {
              const moved = movePromptLine(editor, "up", promptInputBudget(this.#host.width()));
              if (moved !== undefined) apply(moved);
              else recall(this.#promptHistory.previous(editor.text));
            }
            break;
          case "down":
          case "ctrl-n":
            if (this.#typeahead.move(1)) {
              this.#paint();
              break;
            }
            {
              const moved = movePromptLine(editor, "down", promptInputBudget(this.#host.width()));
              if (moved !== undefined) {
                apply(moved);
              } else {
                const next = this.#promptHistory.next();
                if (next !== undefined) apply(lineOf(next));
              }
            }
            break;
          case "tab": {
            const completed = this.#typeahead.acceptTab();
            if (completed !== undefined) apply(lineOf(completed));
            break;
          }
          case "escape":
            if (this.#typeahead.dismiss()) {
              this.#paint();
              break;
            }
            if (working) {
              if (!cancelling) {
                cancel();
                break;
              }
              this.#cancelRequested = false;
              finish({ type: "interrupt" });
            }
            break;
          case "enter": {
            const action = this.#typeahead.resolveEnter(editor.text);
            if (action.kind === "complete") {
              apply(lineOf(action.text));
              break;
            }
            const prompt = action.text;
            if (prompt.trim().length === 0) break;
            const matchedSpec = findCommandSpec(
              prompt,
              this.#resolvedCommands,
              this.#composedTui?.commands,
            );
            const parsedBuiltin = parsePromptCommand(prompt);
            if (matchedSpec?.history !== "omit") this.#promptHistory.add(prompt);
            this.#draft = EMPTY_LINE;
            this.#syncInput(EMPTY_LINE);
            if (matchedSpec !== undefined || parsedBuiltin !== null) {
              this.#blocks.pushCommandEcho(stripTerminalControls(prompt.trim()), (block) =>
                this.#beforePushBlock(block),
              );
              if (working && parsedBuiltin?.type === "cancel") {
                this.#cancelRequested = true;
              }
            } else {
              this.#hasUserMessage = true;
              this.#diagnostics?.recordPrompt();
            }
            finish({ type: "submit", text: prompt });
            break;
          }
          case "ctrl-d":
            if (editor.text.length === 0) {
              this.#requestExit();
              interrupt();
            } else {
              apply(deleteForward(editor));
            }
            break;
          case "ctrl-l":
            this.#logCapture.cycleMode();
            break;
          case "ctrl-r":
            this.#paint();
            break;
          case "ctrl-c":
            if (this.#exitArmed) {
              this.#requestExit();
              interrupt();
              break;
            }
            this.#exitArmed = true;
            apply(EMPTY_LINE);
            break;
          default:
            break;
        }
      });
    });
  }

  get theme(): Theme {
    return this.#theme;
  }

  get resolvedPromptCommands(): readonly PromptCommandSpec[] {
    return this.#resolvedCommands;
  }

  width(): number {
    return this.#host.width();
  }

  height(): number {
    return this.#host.height();
  }

  requestRender(): void {
    this.#paint();
  }

  bindTuiContext(ctx: TuiContext): void {
    this.#tuiContext = ctx;
  }

  pushOverlay(overlay: TuiOverlay): TuiOverlayHandle {
    this.#start();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      const idx = this.#customOverlays.findIndex((entry) => entry.overlay === overlay);
      if (idx >= 0) {
        const [removed] = this.#customOverlays.splice(idx, 1);
        removed?.keyHandle.release();
      }
      this.#paint();
    };
    const keyHandle = this.#host.pushKeyConsumer((key) => {
      if (overlay.onKey(key, close) !== false) this.#paint();
    });
    this.#customOverlays.push({ overlay, keyHandle });
    this.#paint();
    return { close };
  }

  enterAltScreen(view: TuiAltScreenView): TuiOverlayHandle {
    this.#start();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      const idx = this.#customAltViews.findIndex((entry) => entry.view === view);
      if (idx >= 0) {
        const [removed] = this.#customAltViews.splice(idx, 1);
        removed?.keyHandle.release();
      }
      if (this.#customAltViews.length === 0 && this.#host.altScreen.active) {
        this.#host.altScreen.exit();
        this.#host.live.hideCursor();
      }
      this.#paint();
    };
    const keyHandle = this.#host.pushKeyConsumer((key) => {
      if (view.onKey(key, close) !== false) this.#paint();
    });
    this.#customAltViews.push({ view, keyHandle });
    this.#paint();
    return { close };
  }

  pushCustomBlock(block: Block): void {
    this.#blocks.push(block, (entry) => this.#beforePushBlock(entry));
    this.#paint();
  }

  upsertCustomBlock(block: Block): void {
    this.#blocks.upsert(block, (entry) => this.#beforePushBlock(entry));
    this.#paint();
  }

  removeCustomBlock(id: string): void {
    this.#blocks.remove(id);
    this.#paint();
  }

  getDraftText(): string {
    return this.#inputActive ? this.#inputText : this.#draft.text;
  }

  clearCancelRequested(): void {
    if (!this.#cancelRequested) return;
    this.#cancelRequested = false;
    this.#paint();
  }

  renderConversation(view: AgentTUIConversationView): void {
    const wasWorking = this.#view?.working === true;
    const wasResuming = this.#view?.resuming === true;
    this.#view = view;
    if (view.conversation.messages.some((message) => message.role === "user")) {
      this.#hasUserMessage = true;
    }
    this.#blocks.applyConversation(view, this.#transcriptOptions(), (block) =>
      this.#beforePushBlock(block),
    );
    if (view.working && view.resuming !== true && (!wasWorking || wasResuming)) {
      this.#settledStatus = undefined;
      if (!this.#turnClock.armed) this.#turnClock.arm(view.data.usage);
    } else if (!view.working) {
      const cancelled = this.#cancelRequested;
      this.#cancelRequested = false;
      if (wasWorking) {
        if (wasResuming || cancelled) {
          this.#settledStatus = undefined;
        } else {
          const latestTurnId = view.data.view.session.latestTurnId;
          const latestFailure =
            latestTurnId === undefined
              ? undefined
              : view.data.failures.findLast((failure) => failure.turnId === latestTurnId);
          if (view.data.sessionFailed || latestFailure !== undefined) {
            const failureMsg =
              latestFailure?.error.message ?? view.data.failures.at(-1)?.error.message;
            this.#settledStatus =
              failureMsg === undefined ? { state: "error" } : { state: "error", msg: failureMsg };
          } else {
            this.#settledStatus = { state: "done" };
          }
        }
        if (!wasResuming && this.#inputActive) this.#commitTurnStats();
      }
    }
    this.#syncActivityTicker();
    this.#syncProgramStatus();
    this.#paint();
  }

  async readToolApproval(
    request: AgentTUIToolApprovalRequest,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIToolApprovalResponse> {
    this.#start(options);
    const wasInputActive = this.#inputActive;
    const previousReject = this.#rejectActiveReader;
    this.#blockedStatus = { state: "blocked", kind: "permission", msg: request.toolName };
    this.#syncProgramStatus();
    try {
      return await runToolApprovalModal(this.#modalContext(), request);
    } finally {
      this.#blockedStatus = undefined;
      this.#rejectActiveReader = previousReject;
      this.#inputActive = wasInputActive && this.#applyDraft !== undefined;
      this.#syncProgramStatus();
      if (this.#inputActive || this.#customAltViews.length > 0 || this.#customOverlays.length > 0) {
        this.#paint();
      }
    }
  }

  async readInputQuestion(
    question: AgentTUIInputQuestion,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIInputQuestionResponse | undefined> {
    this.#start(options);
    const wasInputActive = this.#inputActive;
    const previousReject = this.#rejectActiveReader;
    this.#promptPlaceholderActive = false;
    this.#blockedStatus = { state: "blocked", kind: "question", msg: question.prompt };
    this.#syncProgramStatus();
    try {
      return await runInputQuestionModal(this.#modalContext(), question);
    } finally {
      this.#blockedStatus = undefined;
      this.#rejectActiveReader = previousReject;
      this.#inputActive = wasInputActive && this.#applyDraft !== undefined;
      this.#syncProgramStatus();
      if (this.#inputActive || this.#customAltViews.length > 0 || this.#customOverlays.length > 0) {
        this.#paint();
      }
    }
  }

  async choosePromptCommand(commands: readonly PromptCommandSpec[]): Promise<string | undefined> {
    this.#start();
    return await runCommandPickerModal(this.#modalContext(), commands);
  }

  async showInfoPanel(text: string): Promise<void> {
    this.#start();
    await runInfoPanelModal(this.#modalContext(), text);
  }

  setVercelStatus(status: VercelStatusSnapshot): void {
    this.#vercelStatus = status;
    this.#paint();
  }

  setRemoteConnectionStatus(status: RemoteConnectionSnapshot): void {
    this.#remoteConnection = status;
    this.#paint();
  }

  reset(): void {
    this.#blocks.reset();
    this.#clearConversationState();
    this.#blockedStatus = undefined;
    this.#settledStatus = undefined;
    this.#hasUserMessage = false;
    this.#logCapture.resetRebuild();
    if (this.#agentHeader !== undefined) {
      this.#blocks.recordAgentHeader(this.#renderAgentHeaderRows(), (block) =>
        this.#beforePushBlock(block),
      );
    }
    this.#syncProgramStatus();
    if (this.#host.isInteractive) {
      if (!this.#host.altScreen.active) this.#host.live.clearAll();
      this.#paint();
    }
  }

  renderSessionBoundary(): void {
    this.#commitTurnStats();
    this.#blocks.appendSessionBoundary(this.#transcriptOptions(), this.#theme, (block) =>
      this.#beforePushBlock(block),
    );
    this.#clearConversationState();
    this.#paint();
  }

  renderNotice(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    this.#blocks.push({ kind: "notice", body: content, live: false }, (block) =>
      this.#beforePushBlock(block),
    );
    this.#paint();
  }

  restoreDraft(
    text: string,
    options?: { readonly merge?: boolean; readonly notice?: boolean },
  ): void {
    const apply = this.#inputActive ? this.#applyDraft : undefined;
    const current = apply === undefined ? this.#draft.text : this.#inputText;
    if (current.length > 0 && options?.merge !== true) return;
    const restored = stripPromptControlCharacters(text);
    const line = lineOf(current.length > 0 ? `${restored}\n\n${current}` : restored);
    if (apply === undefined) this.#draft = line;
    else apply(line);
    if (options?.notice !== false) {
      this.renderNotice(
        "The turn was cancelled from outside this prompt, so its message is back in the input.",
      );
    }
  }

  renderSetupWarning(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) {
      this.clearSetupWarning();
      return;
    }
    this.#start();
    this.#setupAttention = content;
    this.#paint();
  }

  clearSetupWarning(): void {
    if (this.#setupAttention === undefined) return;
    this.#setupAttention = undefined;
    this.#paint();
  }

  renderCommandInvocation(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    this.#blocks.pushCommandEcho(content, (block) => this.#beforePushBlock(block));
    this.#paint();
  }

  finishCommand(outcome: CommandPresentation): void {
    if (
      outcome.kind === "result" &&
      outcome.message !== undefined &&
      outcome.message.trim() !== ""
    ) {
      this.#start();
    }
    if (this.#blocks.finishCommand(outcome, (block) => this.#beforePushBlock(block))) {
      this.#paint();
    }
  }

  renderError(title: string, message: string): void {
    this.#start();
    const cleanTitle = stripTerminalControls(title);
    const cleanBody = stripTerminalControls(message);
    this.#diagnostics?.append({
      source: "workflow",
      summary: `${cleanTitle}: ${cleanBody}`,
      detail: cleanBody,
    });
    this.#pushBlock({ kind: "error", title: cleanTitle, body: cleanBody, live: false });
    this.#settledStatus = { state: "error", msg: cleanBody || cleanTitle };
    this.#syncProgramStatus();
    this.#paint();
  }

  setSessionId(sessionId: string): void {
    this.#sessionId = sessionId;
  }

  logDisplayMode(): LogDisplayMode {
    return this.#logCapture.mode;
  }

  setLogDisplayMode(mode: LogDisplayMode): void {
    this.#logCapture.setMode(mode);
  }

  flushDelayedDevBuildErrors(): void {
    this.#logCapture.flushDelayedDevBuildErrors();
  }

  shutdown(): void {
    this.#stop();
    this.#typeahead.dispose();
    if (this.#host.everInteractive && !this.#partingLinePrinted) {
      this.#partingLinePrinted = true;
      const session =
        this.#sessionId === undefined ? "" : ` ${this.#theme.glyph.dot} session ${this.#sessionId}`;
      this.#host.output.write(`${this.#theme.colors.dim(`${eveVersionTag()}${session}`)}\n`);
    }
  }

  handOff(committedRows?: readonly string[]): void {
    this.#handingOff = true;
    this.#partingLinePrinted = true;
    if (committedRows === undefined) return;
    this.#composerPending = false;
    this.#startupPreamble = [];
    this.#blocks.queueCommittedRows(committedRows);
    this.#paint();
    this.#frameKept = true;
  }

  requestInterrupt(): void {
    if (this.#setupFlowHost.active) this.#host.dispatchSyntheticKey({ type: "ctrl-c" });
    this.#stop();
  }

  exitRequested(): boolean {
    return this.#exitRequested;
  }

  #requestExit(): void {
    this.#exitRequested = true;
    this.#onExitRequest?.();
  }

  #start(options?: AgentTUISessionOptions): void {
    this.#title = options?.title ?? this.#title;
    this.#host.start(() => this.#logCapture.install());
  }

  #stop(): void {
    if (this.#host.altScreen.active) this.#host.altScreen.exit();
    this.#hitlDrawer = undefined;
    const closeTransientPanel = this.#transientPanelClose;
    if (closeTransientPanel !== undefined) {
      this.#transientPanelClose = undefined;
      this.#transientPanel = undefined;
      this.finishCommand({ kind: "dismiss" });
      closeTransientPanel();
    }
    for (const entry of this.#customOverlays.splice(0)) entry.keyHandle.release();
    for (const entry of this.#customAltViews.splice(0)) entry.keyHandle.release();
    this.#closeTraceViewer();
    const rejectReader = this.#rejectActiveReader;
    this.#rejectActiveReader = undefined;
    rejectReader?.(interruptedError());
    this.#logCapture.clearTimers();

    this.#host.stop({
      frameKept: this.#frameKept,
      handingOff: this.#handingOff,
      beforeRelease: () => {
        this.#logCapture.settleDevRebuild();
        this.#blocks.settleCommandEcho();
        this.#blocks.settleAllAnonymousLogs();
        this.#composerPending = false;
        this.#paint();
      },
      afterRelease: () => {
        this.#logCapture.remove();
      },
    });
    this.#programStatus.clear();
  }

  #resumeStartupDraft(): void {
    if (this.#startupEditor === undefined || this.#startupKeyHandle === undefined) return;
    this.#host.clearKeyFlush();
    this.#syncInput(this.#startupEditor);
    this.#inputActive = true;
  }

  #syncInput(state: LineState): void {
    this.#inputText = state.text;
    this.#inputCursor = state.cursor;
  }

  #syncTypeahead(text: string): void {
    this.#typeahead.sync(
      text,
      () => this.#inputActive,
      () => this.#inputText,
    );
  }

  #clearConversationState(): void {
    this.#blocks.clearConversation();
    this.#view = undefined;
    this.#cancelRequested = false;
    this.#turnClock.reset();
    this.#syncActivityTicker();
  }

  #hasLiveSessionActivity(): boolean {
    return this.#view?.working === true || this.#blocks.transcript.tasks.length > 0;
  }

  #stopTicker(): void {
    if (this.#hasLiveSessionActivity()) return;
    this.#host.clearTicker();
  }

  #syncActivityTicker(): void {
    if (this.#hasLiveSessionActivity()) {
      if (!this.#host.tickActive) {
        this.#activityPulseStartedAtMs = Date.now();
        this.#host.startTicker();
      }
    } else if (
      !this.#setupFlowHost.active &&
      this.#startupPhase === undefined &&
      this.#flowlessStatus === undefined
    ) {
      this.#host.clearTicker();
    }
  }

  #beforePushBlock(block: Block): void {
    if (block.id !== this.#logCapture.activeRebuildId) this.#logCapture.settleDevRebuild();
  }

  #pushBlock(block: Block): void {
    this.#blocks.push(block, (candidate) => this.#beforePushBlock(candidate));
  }

  #commitTurnStats(): void {
    const settled = this.#turnClock.settle(this.#usage());
    if (settled === undefined) return;
    this.#lastTurnStats = settled;
    this.#diagnostics?.reportStats();
    if (this.#composedTui !== undefined && this.#tuiContext !== undefined) {
      this.#composedTui.onEvent(
        {
          type: "turn-settled",
          elapsedMs: settled.elapsedMs,
          usage: {
            inputTokens: settled.inputTokens,
            outputTokens: settled.outputTokens,
          },
        },
        this.#tuiContext,
      );
    }

    if (
      settled.elapsedMs <= TURN_STATS_MIN_DURATION_MS &&
      settled.inputTokens <= TURN_STATS_MIN_INPUT_TOKENS
    ) {
      return;
    }

    let body = `Done in ${turnStatsBody(settled, this.#theme)}`;
    const contextTokens = this.#view?.data.lastStepUsage?.inputTokens ?? 0;
    if (this.#contextSize !== undefined && this.#contextSize > 0 && contextTokens > 0) {
      const fill = Math.round((contextTokens / this.#contextSize) * 100);
      body += ` ${this.#theme.glyph.dot} ${fill}% context`;
    }
    this.#pushBlock({ kind: "turn-stats", body, live: false });
  }

  #usage(): TokenUsage {
    return this.#view?.data.usage ?? { inputTokens: 0, outputTokens: 0 };
  }

  #transcriptOptions(): TranscriptOptions {
    return {
      tools: this.#tools,
      reasoning: this.#reasoning,
      subagents: this.#subagents,
      connectionAuth: this.#connectionAuth,
      subagentNames: this.#subagentNames,
      diagnosticsPath: this.#diagnostics?.displayPath,
      dot: this.#theme.glyph.dot,
    };
  }

  #inputContextLabel(context: AgentTUIInputContext | undefined): string | undefined {
    if (
      context?.taskId === undefined ||
      context.requester !== undefined ||
      this.#view === undefined
    ) {
      return inputContextLabel(context, this.#theme);
    }
    const requester = this.#blocks.transcript.taskLabel(this.#view.conversation, context.taskId);
    return inputContextLabel(
      requester === undefined ? context : { ...context, requester },
      this.#theme,
    );
  }

  #modalContext(): ModalContext {
    return {
      host: this.#host,
      theme: this.#theme,
      killRing: this.#killRing,
      paint: () => this.#paint(),
      stop: () => this.#stop(),
      setInputActive: (active) => {
        this.#inputActive = active;
      },
      syncInput: (state) => this.#syncInput(state),
      setHitlDrawer: (drawer) => {
        this.#hitlDrawer = drawer;
      },
      setTransientPanel: (panel, onClose) => {
        this.#transientPanel = panel;
        this.#transientPanelClose = onClose;
      },
      closeTransientPanel: () => {
        this.#transientPanel = undefined;
        this.finishCommand({ kind: "dismiss" });
        this.#transientPanelClose = undefined;
        this.#paint();
      },
      setRejectActiveReader: (reject) => {
        this.#rejectActiveReader = reject;
      },
      upsertBlock: (block) =>
        this.#blocks.upsert(block, (candidate) => this.#beforePushBlock(candidate)),
      removeBlock: (id) => this.#blocks.remove(id),
      inputContextLabel: (context) => this.#inputContextLabel(context),
    };
  }

  async #openTraceViewer(options: TraceViewerOpenOptions): Promise<void> {
    if (this.#traceView !== undefined || !this.#host.isInteractive) return;
    const session = new TraceViewerSession({
      ...options,
      theme: this.#theme,
      dimensions: () => ({ width: this.#host.width(), height: this.#host.height() }),
      paint: (rows) => this.#host.altScreen.paint(rows, this.#host.height()),
      tracingDisabled: process.env.EVE_TRACES === "off",
      copyText: (text) =>
        copyTextToClipboard(text, (chunk) => this.#host.altScreen.writeRaw(chunk)),
      terminalBackground: this.#host.terminalBackground,
    });
    this.#traceView = session;
    this.#host.altScreen.enter();
    if (this.#theme.color) this.#host.altScreen.writeRaw(BACKGROUND_COLOR_QUERY);
    await new Promise<void>((resolve) => {
      this.#traceViewClose = resolve;
      this.#traceViewKeyHandle = this.#host.pushKeyConsumer((key) => {
        if (session.handleKey(key) === "close") this.#closeTraceViewer();
      });
      session.start();
    });
  }

  #closeTraceViewer(): void {
    const session = this.#traceView;
    if (session === undefined) return;
    this.#traceView = undefined;
    session.dispose();
    this.#traceViewKeyHandle?.release();
    this.#traceViewKeyHandle = undefined;
    this.#host.altScreen.exit();
    this.#host.live.hideCursor();
    this.#paint();
    this.#host.live.showCursor();
    const resolve = this.#traceViewClose;
    this.#traceViewClose = undefined;
    resolve?.();
  }

  #acknowledgeSettledStatus(): void {
    if (this.#settledStatus === undefined) return;
    this.#settledStatus = undefined;
    this.#syncProgramStatus();
  }

  #syncProgramStatus(): void {
    if (!this.#host.isInteractive) return;
    if (this.#blockedStatus !== undefined) {
      this.#programStatus.report(this.#blockedStatus);
      return;
    }
    if (this.#setupFlowHost.active) {
      this.#programStatus.report({ state: "blocked", kind: "auth", msg: "Setup required" });
      return;
    }
    if (this.#view?.working === true && this.#flowlessStatus === undefined) {
      this.#programStatus.report({
        state: "working",
        msg: turnActivity(this.#view, this.#blocks.transcript.tasks),
      });
      return;
    }
    if (this.#settledStatus !== undefined) {
      this.#programStatus.report(this.#settledStatus);
      return;
    }
    this.#programStatus.report({ state: "idle" });
  }

  #paint(): void {
    if (!this.#host.isInteractive || this.#frameKept) return;
    if (this.#composerPending) {
      this.#paintDeferred = true;
      return;
    }
    if (this.#painting) {
      this.#paintAgain = true;
      return;
    }

    this.#painting = true;
    try {
      do {
        this.#paintAgain = false;
        this.#paintNow();
      } while (this.#paintAgain);
    } finally {
      this.#painting = false;
    }
  }

  #paintNow(): void {
    if (!this.#host.isInteractive) return;
    this.#syncProgramStatus();
    if (this.#traceView !== undefined) {
      this.#traceView.repaint();
      return;
    }

    const width = this.#host.width();
    const height = this.#host.height();

    const activeAltEntry = this.#customAltViews.at(-1);
    if (
      activeAltEntry !== undefined &&
      this.#hitlDrawer === undefined &&
      this.#transientPanel === undefined
    ) {
      if (!this.#host.altScreen.active) {
        this.#host.altScreen.enter({ cursor: "hidden", mouse: activeAltEntry.view.mouse ?? false });
      }
      this.#host.altScreen.paint(activeAltEntry.view.render(this.#tuiRenderContext(width)), height);
      return;
    }

    if (this.#host.altScreen.active) {
      this.#host.altScreen.exit();
      this.#host.live.hideCursor();
    }

    const footer = this.#footerRows(width);
    const startupHeader =
      this.#startupHeader === undefined
        ? []
        : [
            ...this.#startupPreamble.map((row) => clipVisible(row, width)),
            ...this.#renderAgentHeaderRows(),
          ];

    const { committed, liveRows } = this.#blocks.commitAndRender({
      width,
      height,
      startupHeader,
      footer,
      theme: this.#theme,
      isHiddenLog: (block) => this.#isHiddenBlock(block),
      renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
    });

    if (committed.length > 0) this.#host.live.flush(committed, liveRows);
    else this.#host.live.update(liveRows);
  }

  #replayTranscript(): void {
    if (!this.#host.isInteractive) return;
    if (this.#host.altScreen.active) {
      this.#paint();
      return;
    }
    const width = this.#host.width();
    const { committed, liveRows } = this.#blocks.replayFrames({
      width,
      height: this.#host.height(),
      headerRows: this.#renderAgentHeaderRows(),
      footer: this.#footerRows(width),
      theme: this.#theme,
      isHiddenLog: (block) => this.#isHiddenBlock(block),
      renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
    });
    this.#host.live.clearAll();
    this.#host.live.flush(committed, liveRows);
  }

  #isHiddenBlock(block: Block): boolean {
    return this.#logCapture.isHiddenLog(block) || (this.#composedTui?.hideBlock(block) ?? false);
  }

  #tuiRenderContext(width: number): TuiRenderContext {
    const view = this.#view;
    return {
      store: this.#tuiContext?.store as TuiRenderContext["store"],
      snapshot: this.#tuiContext?.store.snapshot as TuiRenderContext["snapshot"],
      view,
      usage: view?.data.usage ?? { inputTokens: 0, outputTokens: 0 },
      lastStepUsage: view?.data.lastStepUsage,
      agentHeader: this.#agentHeader,
      tasks: this.#blocks.transcript.tasks,
      working: view?.working === true,
      startupPhase: this.#startupPhase,
      exitArmed: this.#exitArmed,
      editor: this.#inputActive
        ? { text: this.#inputText, cursor: this.#inputCursor }
        : this.#draft,
      caretVisible: this.#host.caretVisible,
      theme: this.#theme,
      width,
      height: this.#host.height(),
      turnClock: this.#turnClock,
    };
  }

  #renderAgentHeaderRows(): string[] {
    const header = this.#agentHeader;
    const startup = this.#startupHeader;
    if (header === undefined && startup === undefined) return [];
    const width = this.#host.width();
    const buildDefault = () => {
      const input: Parameters<typeof buildAgentHeader>[0] = {
        name: header?.name ?? startup?.name,
        theme: this.#theme,
        width,
      };
      if (header?.info !== undefined) input.info = header.info;
      return buildAgentHeader(input);
    };
    if (this.#composedTui !== undefined) {
      return this.#composedTui.header(this.#tuiRenderContext(width), buildDefault);
    }
    return buildDefault();
  }

  #renderBlock(block: DisplayBlock, width: number, previous: PreviousBlock | undefined): string[] {
    const context: Parameters<typeof renderBlockLines>[3] = {
      renderMarkdown: this.#renderMarkdown,
      activityPulse: progressPulseGlyph(this.#activityPulseStartedAtMs, this.#theme.unicode),
    };
    if (previous !== undefined) context.previous = previous;
    if (this.#setupFlowHost.active) context.setupFlowOpen = true;
    if (this.#transientPanel !== undefined) context.transientPanelOpen = true;
    const rows =
      block.kind === "tool" && this.#composedTui !== undefined
        ? this.#composedTui.toolBlock(
            { block, width, theme: this.#theme, previous, renderContext: context },
            () => renderBlockLines(block, width, this.#theme, context),
          )
        : renderBlockLines(block, width, this.#theme, context);
    return (block.depth ?? 0) === 0 && leadsWithGap(block, previous) ? ["", ...rows] : rows;
  }

  #taskPanelRows(
    width: number,
    maxRows = Math.max(8, Math.floor(this.#host.height() / 2)),
  ): string[] {
    const tasks = this.#blocks.transcript.tasks;
    if (tasks.length === 0) return [];
    const working =
      this.#view?.working === true &&
      this.#view.resuming !== true &&
      this.#flowlessStatus === undefined;
    const now = Date.now();
    const activity =
      working && this.#view !== undefined ? turnActivity(this.#view, tasks) : "Working";
    return renderTaskPanelRows(tasks, {
      width,
      theme: this.#theme,
      nowMs: now,
      maxRows,
      activity: activity.startsWith("Waiting for ") ? "Waiting" : activity,
      turnElapsedMs: working ? Math.max(0, now - (this.#turnClock.startedAtMs ?? now)) : undefined,
    });
  }

  #footerRows(width: number): string[] {
    const renderCtx = this.#composedTui === undefined ? undefined : this.#tuiRenderContext(width);
    return renderFooter({
      width,
      height: this.#host.height(),
      theme: this.#theme,
      transientPanel: this.#transientPanel,
      hitlDrawer: this.#hitlDrawer,
      setupFlowDrawer: () => this.#setupFlowHost.renderDrawer(width, this.#startupPhase),
      setupFlowLines: this.#setupFlowHost.lines,
      setupFlowStatusText: this.#setupFlowHost.statusText,
      setupAttention: this.#setupAttention,
      startupPhase: this.#startupPhase,
      startupStartedAt: this.#startupStartedAt,
      hasStartupEditor: this.#startupEditor !== undefined,
      view: this.#view,
      tasks: this.#blocks.transcript.tasks,
      taskPanelRows: (w, maxRows) => this.#taskPanelRows(w, maxRows),
      startupQueue: this.#startupQueue,
      flowlessStatus: this.#flowlessStatus,
      cancelRequested: this.#cancelRequested,
      inputActive: this.#inputActive,
      inputText: this.#inputText,
      inputCursor: this.#inputCursor,
      draft: this.#draft,
      caretVisible: this.#host.caretVisible,
      exitArmed: this.#exitArmed,
      promptPlaceholderActive: this.#promptPlaceholderActive,
      hasUserMessage: this.#hasUserMessage,
      initialPromptPlaceholder: this.#initialPromptPlaceholder,
      inlineHint: this.#typeahead.inlineHint(),
      typeaheadRows: this.#typeahead.drawerRows(this.#inputText, this.#theme, width),
      turnClock: this.#turnClock,
      usage: this.#usage(),
      lastTurnStats: this.#lastTurnStats,
      assistantResponseStats: this.#assistantResponseStats,
      devBuildStatus: this.#logCapture.visibleDevBuildStatus,
      logLevelHintActive: this.#logCapture.logLevelHintActive,
      logs: this.#logCapture.mode,
      agentHeader: this.#agentHeader,
      vercelStatus: this.#vercelStatus,
      remoteConnection: this.#remoteConnection,
      ...(this.#composedTui !== undefined &&
        renderCtx !== undefined && {
          customOverlayRows: this.#composedTui.overlay(renderCtx, () => {
            const active = this.#customOverlays.at(-1);
            return active === undefined ? [] : active.overlay.render(renderCtx);
          }),
          renderAbovePrompt: (defaultRows: string[]) =>
            this.#composedTui!.abovePrompt(renderCtx, () => defaultRows),
          renderPrompt: (defaultRows: string[]) =>
            this.#composedTui!.prompt(renderCtx, () => defaultRows),
          renderStatusLine: (defaultLines: string[]) =>
            this.#composedTui!.statusLine(renderCtx, () => defaultLines),
        }),
    });
  }
}

function mergePromptCommands(
  base: readonly PromptCommandSpec[],
  composed: ComposedTui | undefined,
): readonly PromptCommandSpec[] {
  if (composed === undefined) return base;
  const byName = new Map<string, PromptCommandSpec>();
  for (const spec of base) {
    if (!composed.disabledCommands.has(spec.name)) byName.set(spec.name, spec);
  }
  for (const [name, cmd] of composed.commands.entries()) {
    const spec: PromptCommandSpec = {
      name,
      aliases: cmd.aliases ?? [],
      description: cmd.description,
      takesArgument: cmd.takesArgument ?? cmd.argumentHint !== undefined,
      history: cmd.history ?? "keep",
      build: () => ({ type: "help" }),
      ...(cmd.argumentHint !== undefined && { argumentHint: cmd.argumentHint }),
      ...(cmd.typeahead !== undefined
        ? { typeahead: cmd.typeahead }
        : cmd.suggest !== undefined
          ? { typeahead: { maxArguments: 2, loadingLabel: `${name} options` } }
          : {}),
    };
    byName.set(name, spec);
  }
  return [...byName.values()];
}

function findCommandSpec(
  raw: string,
  commands: readonly PromptCommandSpec[],
  customCommands?: ReadonlyMap<string, TuiCommand>,
): PromptCommandSpec | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const body = trimmed.slice(1);
  if (body.length === 0) return undefined;
  const space = body.search(/\s/u);
  const token = space < 0 ? body : body.slice(0, space);
  const hasArgument = space >= 0;
  for (const spec of commands) {
    if (![spec.name, ...spec.aliases].includes(token)) continue;
    if (!hasArgument || spec.takesArgument || customCommands?.has(spec.name) === true) return spec;
  }
  return undefined;
}
