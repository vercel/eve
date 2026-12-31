import { eveVersionTag } from "#cli/banner.js";
import { clipVisible, stripTerminalControls, visibleLength } from "#shared/terminal-text.js";

import type { DevDiagnostics } from "../diagnostics.js";
import { buildAgentHeader } from "./session/agent-header.js";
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
  isPromptControlCommand,
  parsePromptCommand,
  PROMPT_COMMANDS,
  promptCommandSpec,
  type PromptCommandSpec,
} from "./composer/prompt-commands.js";
import { initialPromptPlaceholder } from "./composer/prompt-placeholder.js";
import { inputContextLabel } from "./modals/question-panel.js";
import type { RemoteConnectionSnapshot } from "./session/remote-connection-types.js";
import type { SetupFlowRenderer } from "./setup/setup-flow.js";
import { SetupFlowHost } from "./setup/setup-flow-host.js";
import {
  clampAgentIndex,
  filterAgentNodes,
  renderAgentBreadcrumb,
  renderAgentRailRows,
  ROOT_AGENT_ID,
  type AgentTreeNode,
} from "./composer/agent-switcher.js";
import { tuiSessionData } from "./transcript/conversation-view.js";
import { TerminalHost, type KeyConsumerHandle } from "./terminal/terminal-host.js";
import type { TerminalKey } from "./terminal/key-stream.js";
import { ViewportScroll } from "./terminal/viewport.js";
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
  onExitRequest?: () => void;
};

const DEFAULT_ASSISTANT_RESPONSE_STATS: AssistantResponseStatsMode = "tokensPerSecond";
const TURN_STATS_MIN_DURATION_MS = 10_000;
const TURN_STATS_MIN_INPUT_TOKENS = 20_000;

export class TerminalRenderer implements AgentTUIRenderer {
  readonly #host: TerminalHost;
  readonly #programStatus: ProgramStatusReporter;
  readonly #viewport = new ViewportScroll();
  readonly #scrollByAgent = new Map<string, number | undefined>();
  readonly #draftByAgent = new Map<string, LineState>();
  readonly #blocks = new BlockStream();
  readonly #childBlocks = new BlockStream();
  #renderedChildId?: string;
  #focusedChildView?: { readonly id: string; readonly view: AgentTUIConversationView };
  #onAgentFocusChange?: (agentId: string) => void;
  #agentTree: readonly AgentTreeNode[] = [];
  #activeAgentId = ROOT_AGENT_ID;
  readonly #cancellingAgents = new Set<string>();
  #agentSwitcher?: {
    readonly originId: string;
    query: string;
    selectedIndex: number;
    closeArmedId?: string;
  };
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
  #armExitOnNextPrompt = false;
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

    this.#programStatus = new ProgramStatusReporter(
      output.write.bind(output),
      Boolean(output.isTTY) && supportsProgramStatus(),
    );

    this.#host = new TerminalHost(input, output, {
      onPaint: () => this.#paint(),
      onKey: (key) => {
        this.#killRing.interruptYank(key);
        this.#acknowledgeSettledStatus();
        this.#handleViewportScrollKey(key);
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

    this.#typeahead = new TypeaheadController({
      commands: options?.availablePromptCommands ?? PROMPT_COMMANDS,
      provider: options?.argumentSuggestions,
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
    this.#exitArmed = this.#armExitOnNextPrompt;
    this.#armExitOnNextPrompt = false;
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
        keyHandle?.release();
        keyHandle = undefined;
        this.#typeahead.clear();
        this.#host.stopCaretBlink();
        this.#stop();
        reject(interruptedError());
      };
      const setEditor = (next: LineState) => {
        editor = next;
      };
      const cancel = () => {
        if (this.#activeAgentId === ROOT_AGENT_ID) this.#cancelRequested = true;
        else this.#cancellingAgents.add(this.#activeAgentId);
        finish(
          this.#activeAgentId === ROOT_AGENT_ID
            ? { type: "cancel" }
            : { type: "cancel", agentId: this.#activeAgentId },
        );
      };

      keyHandle = this.#host.pushKeyConsumer((key) => {
        if (key.type !== "ctrl-c" && this.#exitArmed) {
          this.#exitArmed = false;
          this.#paint();
        }
        if (this.#agentSwitcher !== undefined) {
          this.#handleAgentSwitcherKey(key, setEditor, (agentId) => {
            finish({ type: "close-agent", agentId });
          });
          return;
        }
        if (this.#activeAgentNode()?.readOnly === true) {
          if (key.type === "escape") {
            this.#switchToAgent(ROOT_AGENT_ID, setEditor);
          } else if (key.type === "ctrl-c") {
            this.#requestExit();
            interrupt();
          }
          return;
        }
        const edited = this.#killRing.apply(editor, key, { multiline: true });
        if (edited !== undefined) {
          apply(edited);
          return;
        }
        const working =
          this.#activeAgentId === ROOT_AGENT_ID
            ? this.#view?.working === true
            : this.#activeAgentNode()?.status === "working";
        const cancelling =
          this.#activeAgentId === ROOT_AGENT_ID
            ? this.#cancelRequested
            : this.#cancellingAgents.has(this.#activeAgentId);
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
                else if (editor.text.length === 0 && this.#agentTree.length > 1) {
                  this.openAgentSwitcher();
                }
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
            if (working && !cancelling) {
              cancel();
              break;
            }
            if (this.#activeAgentId !== ROOT_AGENT_ID) {
              this.#switchToAgent(ROOT_AGENT_ID, setEditor);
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
            this.#viewport.setAnchor(undefined);
            if (this.#activeAgentId !== ROOT_AGENT_ID) {
              this.#draft = EMPTY_LINE;
              this.#draftByAgent.set(this.#activeAgentId, EMPTY_LINE);
              this.#syncInput(EMPTY_LINE);
              finish({ type: "submit", text: prompt, agentId: this.#activeAgentId });
              break;
            }
            if (promptCommandSpec(prompt)?.spec.history !== "omit") this.#promptHistory.add(prompt);
            this.#draft = EMPTY_LINE;
            this.#syncInput(EMPTY_LINE);
            if (isPromptControlCommand(prompt)) {
              this.#blocks.pushCommandEcho(stripTerminalControls(prompt.trim()), (block) =>
                this.#beforePushBlock(block),
              );
              if (working && parsePromptCommand(prompt)?.type === "cancel") {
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

  onAgentFocusChange(listener: (agentId: string) => void): void {
    this.#onAgentFocusChange = listener;
  }

  setFocusedChildView(agentId: string, view: AgentTUIConversationView | undefined): void {
    if (view === undefined) {
      if (this.#focusedChildView?.id === agentId) this.#focusedChildView = undefined;
      return;
    }
    this.#focusedChildView = { id: agentId, view };
    if (this.#activeAgentId === agentId) {
      this.#syncActivityTicker();
      this.#paint();
    }
  }

  setAgentTree(nodes: readonly AgentTreeNode[]): void {
    this.#agentTree = nodes;
    for (const id of this.#cancellingAgents) {
      if (nodes.find((node) => node.id === id)?.status !== "working") {
        this.#cancellingAgents.delete(id);
      }
    }
    if (
      this.#activeAgentId !== ROOT_AGENT_ID &&
      !nodes.some((node) => node.id === this.#activeAgentId)
    ) {
      this.#activeAgentId = ROOT_AGENT_ID;
      this.#focusedChildView = undefined;
      this.#onAgentFocusChange?.(ROOT_AGENT_ID);
    }
    if (this.#agentSwitcher !== undefined) {
      const filtered = filterAgentNodes(nodes, this.#agentSwitcher.query);
      this.#agentSwitcher.selectedIndex = clampAgentIndex(
        filtered,
        this.#agentSwitcher.selectedIndex,
      );
    }
    this.#syncActivityTicker();
    this.#paint();
  }

  openAgentSwitcher(): void {
    if (this.#agentTree.length === 0) return;
    const activeIndex = Math.max(
      0,
      this.#agentTree.findIndex((node) => node.id === this.#activeAgentId),
    );
    const selectedIndex =
      this.#activeAgentId === ROOT_AGENT_ID && this.#agentTree.length > 1 ? 1 : activeIndex;
    this.#scrollByAgent.set(this.#activeAgentId, this.#viewport.anchorTop);
    this.#agentSwitcher = {
      originId: this.#activeAgentId,
      query: "",
      selectedIndex,
    };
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
    if (view.working && !wasWorking) {
      this.#settledStatus = undefined;
      if (view.resuming !== true && !this.#turnClock.armed) this.#turnClock.arm(view.data.usage);
    } else if (!view.working && wasWorking) {
      const cancelled = this.#cancelRequested;
      this.#cancelRequested = false;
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
    this.#syncActivityTicker();
    this.#syncProgramStatus();
    this.#paint();
  }

  async readToolApproval(
    request: AgentTUIToolApprovalRequest,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIToolApprovalResponse> {
    this.#start(options);
    this.#blockedStatus = { state: "blocked", kind: "permission", msg: request.toolName };
    this.#syncProgramStatus();
    try {
      return await runToolApprovalModal(this.#modalContext(), request);
    } finally {
      this.#blockedStatus = undefined;
      this.#syncProgramStatus();
    }
  }

  async readInputQuestion(
    question: AgentTUIInputQuestion,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIInputQuestionResponse | undefined> {
    this.#start(options);
    this.#promptPlaceholderActive = false;
    this.#blockedStatus = { state: "blocked", kind: "question", msg: question.prompt };
    this.#syncProgramStatus();
    try {
      return await runInputQuestionModal(this.#modalContext(), question);
    } finally {
      this.#blockedStatus = undefined;
      this.#syncProgramStatus();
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
    this.#resetAgentViewState();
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
    this.#resetAgentViewState();
    this.#clearConversationState();
    this.#paint();
  }

  #resetAgentViewState(): void {
    this.#childBlocks.reset();
    this.#renderedChildId = undefined;
    this.#focusedChildView = undefined;
    this.#agentTree = [];
    if (this.#activeAgentId !== ROOT_AGENT_ID) {
      this.#activeAgentId = ROOT_AGENT_ID;
      this.#onAgentFocusChange?.(ROOT_AGENT_ID);
    }
    this.#cancellingAgents.clear();
    this.#agentSwitcher = undefined;
    this.#scrollByAgent.clear();
    this.#draftByAgent.clear();
    this.#viewport.setAnchor(undefined);
  }

  renderNotice(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    const target = this.#activeAgentId === ROOT_AGENT_ID ? this.#blocks : this.#childBlocks;
    target.push({ kind: "notice", body: content, live: false }, (block) =>
      this.#beforePushBlock(block),
    );
    this.#paint();
  }

  restoreDraft(
    text: string,
    options?: { readonly merge?: boolean; readonly notice?: boolean },
  ): void {
    if (this.#activeAgentNode()?.readOnly === true) {
      this.#switchToAgent(ROOT_AGENT_ID);
    }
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
    const target = this.#activeAgentId === ROOT_AGENT_ID ? this.#blocks : this.#childBlocks;
    target.push({ kind: "error", title: cleanTitle, body: cleanBody, live: false }, (block) =>
      this.#beforePushBlock(block),
    );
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
    this.#hitlDrawer = undefined;
    const closeTransientPanel = this.#transientPanelClose;
    if (closeTransientPanel !== undefined) {
      this.#transientPanelClose = undefined;
      this.#transientPanel = undefined;
      this.finishCommand({ kind: "dismiss" });
      closeTransientPanel();
    }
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
    return (
      this.#view?.working === true ||
      this.#blocks.transcript.tasks.length > 0 ||
      this.#focusedChildView?.view.working === true ||
      this.#agentTree.some((node) => node.id !== ROOT_AGENT_ID && node.status === "working")
    );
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
    const displayedId = this.#displayedAgentId();

    if (displayedId !== ROOT_AGENT_ID || this.#agentSwitcher !== undefined) {
      if (!this.#host.altScreen.active) {
        this.#host.altScreen.enter({ cursor: "hidden", mouse: true });
      }
      const allRows = this.#displayedTranscriptRows(width);
      const footer = this.#footerRows(width);
      const viewportHeight = Math.max(0, height - footer.length);
      const sliced = this.#viewport.slice(allRows, viewportHeight);
      if (sliced.hiddenBelow > 0 && footer[0] === "") {
        const hint = this.#theme.colors.dim(
          `${this.#theme.glyph.arrowDown} ${sliced.hiddenBelow} below`,
        );
        const hintWidth = visibleLength(hint);
        footer[0] =
          hintWidth >= width ? clipVisible(hint, width) : `${" ".repeat(width - hintWidth)}${hint}`;
      }
      const padding =
        sliced.rows.length < viewportHeight
          ? Array.from({ length: viewportHeight - sliced.rows.length }, () => "")
          : [];
      this.#host.altScreen.paint([...sliced.rows, ...padding, ...footer], height);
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
      isHiddenLog: (block) => this.#logCapture.isHiddenLog(block),
      renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
    });

    if (committed.length > 0) this.#host.live.flush(committed, liveRows);
    else this.#host.live.update(liveRows);
  }

  #displayedAgentId(): string {
    if (this.#agentSwitcher !== undefined) {
      const filtered = filterAgentNodes(this.#agentTree, this.#agentSwitcher.query);
      const target = filtered[clampAgentIndex(filtered, this.#agentSwitcher.selectedIndex)];
      if (target !== undefined) return target.id;
    }
    return this.#activeAgentId;
  }

  #activeAgentNode(): AgentTreeNode | undefined {
    if (this.#activeAgentId === ROOT_AGENT_ID) return undefined;
    return this.#agentTree.find((node) => node.id === this.#activeAgentId);
  }

  #displayedTranscriptRows(width: number): string[] {
    const displayedId = this.#displayedAgentId();
    if (displayedId !== ROOT_AGENT_ID) {
      const liveView =
        this.#focusedChildView?.id === displayedId ? this.#focusedChildView.view : undefined;
      const node = this.#agentTree.find((candidate) => candidate.id === displayedId);
      if (liveView !== undefined || node !== undefined) {
        if (this.#renderedChildId !== displayedId) {
          this.#childBlocks.reset();
          this.#renderedChildId = displayedId;
        }
        if (liveView !== undefined) {
          this.#childBlocks.applyConversation(liveView, this.#transcriptOptions());
        } else if (node !== undefined) {
          const data = tuiSessionData(node.conversation);
          const failures = data.failures.map(({ error, turnId }) => {
            const item: { message: string; turnId?: string } = { message: error.message };
            if (turnId !== undefined) item.turnId = turnId;
            return item;
          });
          this.#childBlocks.applyConversation(
            {
              conversation: node.conversation,
              data,
              failures,
              working: node.status === "working",
            },
            this.#transcriptOptions(),
          );
        }
        return this.#childBlocks.renderAllRows({
          width,
          headerRows: [],
          isHiddenLog: (block) => this.#logCapture.isHiddenLog(block),
          renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
        });
      }
    }
    const headerRows =
      this.#startupHeader !== undefined
        ? [
            ...this.#startupPreamble.map((row) => clipVisible(row, width)),
            ...this.#renderAgentHeaderRows(),
          ]
        : this.#renderAgentHeaderRows();
    return this.#blocks.renderAllRows({
      width,
      headerRows,
      isHiddenLog: (block) => this.#logCapture.isHiddenLog(block),
      renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
    });
  }

  #handleViewportScrollKey(key: TerminalKey): void {
    if (!this.#host.altScreen.active || this.#traceView !== undefined) return;
    if (
      key.type === "mouse" &&
      key.action === "press" &&
      (key.button === 64 || key.button === 65)
    ) {
      const changed = key.button === 64 ? this.#viewport.scrollUp(3) : this.#viewport.scrollDown(3);
      if (changed) this.#paint();
      return;
    }
    if (key.type === "page-up") {
      const step = Math.max(1, Math.floor(this.#host.height() / 2));
      if (this.#viewport.scrollUp(step)) this.#paint();
      return;
    }
    if (key.type === "page-down") {
      const step = Math.max(1, Math.floor(this.#host.height() / 2));
      if (this.#viewport.scrollDown(step)) this.#paint();
    }
  }

  #switchToAgent(targetId: string, setEditor?: (next: LineState) => void): void {
    if (targetId === this.#activeAgentId) {
      this.#paint();
      return;
    }
    this.#scrollByAgent.set(this.#activeAgentId, this.#viewport.anchorTop);
    if (this.#activeAgentNode()?.readOnly !== true) {
      this.#draftByAgent.set(this.#activeAgentId, this.#draft);
    }
    this.#activeAgentId = targetId;
    if (this.#focusedChildView?.id !== targetId) this.#focusedChildView = undefined;
    this.#onAgentFocusChange?.(targetId);
    this.#viewport.setAnchor(this.#scrollByAgent.get(targetId));
    const restored = this.#draftByAgent.get(targetId) ?? EMPTY_LINE;
    this.#draft = restored;
    this.#syncInput(restored);
    this.#syncTypeahead(restored.text);
    setEditor?.(restored);
    this.#paint();
  }

  #handleAgentSwitcherKey(
    key: TerminalKey,
    setEditor: (next: LineState) => void,
    onCloseAgent: (agentId: string) => void,
  ): void {
    const switcher = this.#agentSwitcher;
    if (switcher === undefined) return;
    const filtered = filterAgentNodes(this.#agentTree, switcher.query);

    if (key.type !== "backspace" && switcher.closeArmedId !== undefined) {
      switcher.closeArmedId = undefined;
    }

    switch (key.type) {
      case "up":
      case "ctrl-p": {
        if (filtered.length > 0) {
          const current = clampAgentIndex(filtered, switcher.selectedIndex);
          if (current === 0) {
            this.#agentSwitcher = undefined;
            this.#paint();
            return;
          }
          switcher.selectedIndex = current - 1;
          this.#paint();
        }
        return;
      }
      case "down":
      case "ctrl-n": {
        if (filtered.length > 0) {
          const current = clampAgentIndex(filtered, switcher.selectedIndex);
          if (current + 1 < filtered.length) {
            switcher.selectedIndex = current + 1;
            this.#paint();
          }
        }
        return;
      }
      case "enter": {
        const chosen =
          filtered[clampAgentIndex(filtered, switcher.selectedIndex)]?.id ?? switcher.originId;
        this.#agentSwitcher = undefined;
        this.#switchToAgent(chosen, setEditor);
        return;
      }
      case "escape":
      case "ctrl-c": {
        this.#agentSwitcher = undefined;
        this.#paint();
        return;
      }
      case "backspace": {
        if (switcher.query.length > 0) {
          switcher.query = switcher.query.slice(0, -1);
          switcher.selectedIndex = 0;
          this.#paint();
          return;
        }
        const target = filtered[clampAgentIndex(filtered, switcher.selectedIndex)];
        if (target === undefined || target.id === ROOT_AGENT_ID || target.readOnly) return;
        if (switcher.closeArmedId === target.id) {
          switcher.closeArmedId = undefined;
          this.#agentSwitcher = undefined;
          if (this.#activeAgentId === target.id) this.#switchToAgent(ROOT_AGENT_ID, setEditor);
          else this.#paint();
          onCloseAgent(target.id);
        } else {
          switcher.closeArmedId = target.id;
          this.#paint();
        }
        return;
      }
      case "text": {
        const clean = stripPromptControlCharacters(key.value);
        if (clean.length > 0) {
          switcher.query += clean;
          switcher.selectedIndex = 0;
          this.#paint();
        }
        return;
      }
      default:
        return;
    }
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
      isHiddenLog: (block) => this.#logCapture.isHiddenLog(block),
      renderBlock: (block, w, previous) => this.#renderBlock(block, w, previous),
    });
    this.#host.live.clearAll();
    this.#host.live.flush(committed, liveRows);
  }

  #renderAgentHeaderRows(): string[] {
    const header = this.#agentHeader;
    const startup = this.#startupHeader;
    if (header === undefined && startup === undefined) return [];
    const input: Parameters<typeof buildAgentHeader>[0] = {
      name: header?.name ?? startup?.name,
      theme: this.#theme,
      width: this.#host.width(),
    };
    if (header?.info !== undefined) input.info = header.info;
    return buildAgentHeader(input);
  }

  #renderBlock(block: DisplayBlock, width: number, previous: PreviousBlock | undefined): string[] {
    const context: Parameters<typeof renderBlockLines>[3] = {
      renderMarkdown: this.#renderMarkdown,
      activityPulse: progressPulseGlyph(this.#activityPulseStartedAtMs, this.#theme.unicode),
    };
    if (previous !== undefined) context.previous = previous;
    if (this.#setupFlowHost.active) context.setupFlowOpen = true;
    if (this.#transientPanel !== undefined) context.transientPanelOpen = true;
    const rows = renderBlockLines(block, width, this.#theme, context);
    return (block.depth ?? 0) === 0 && leadsWithGap(block, previous) ? ["", ...rows] : rows;
  }

  #taskPanelRows(width: number): string[] {
    if (this.#agentSwitcher !== undefined || this.#displayedAgentId() !== ROOT_AGENT_ID) return [];
    const now = Date.now();
    const activeChildren = this.#agentTree.filter(
      (node) =>
        node.id !== ROOT_AGENT_ID && (node.status === "working" || node.status === "approval"),
    );
    const activeToolTasks: AgentTreeNode[] = [];
    for (const task of this.#blocks.transcript.tasks) {
      if (task.kind === "agent") continue;
      const elapsedMs = task.startedAtMs > 0 ? Math.max(0, now - task.startedAtMs) : undefined;
      activeToolTasks.push({
        id: task.callId,
        name: task.name,
        depth: 1,
        status: "working",
        ...(task.purpose !== undefined && { activity: task.purpose }),
        ...(elapsedMs !== undefined && { elapsedMs }),
        conversation: this.#agentTree[0]?.conversation ?? {
          view: this.#view!.conversation.view,
          messages: [],
          agents: {},
        },
        readOnly: true,
      });
    }
    if (activeChildren.length === 0 && activeToolTasks.length === 0) return [];
    const rootNode = this.#agentTree[0];
    const passiveNodes: AgentTreeNode[] = [
      ...(rootNode !== undefined ? [rootNode] : []),
      ...activeChildren,
      ...activeToolTasks,
    ];
    return [
      ...renderAgentRailRows({
        nodes: passiveNodes,
        activeAgentId: this.#activeAgentId,
        selecting: false,
        showAgentsHint: this.#agentTree.length > 1,
        width,
        maxRows: 7,
        theme: this.#theme,
      }),
      "",
    ];
  }

  #footerRows(width: number): string[] {
    const switcher = this.#agentSwitcher;
    const agentSwitcherRows =
      switcher === undefined
        ? undefined
        : renderAgentRailRows({
            nodes: filterAgentNodes(this.#agentTree, switcher.query),
            selecting: true,
            selectedIndex: switcher.selectedIndex,
            query: switcher.query,
            ...(switcher.closeArmedId !== undefined && { closeArmedId: switcher.closeArmedId }),
            width,
            theme: this.#theme,
          });
    const displayedId = this.#displayedAgentId();
    const viewingChild = displayedId !== ROOT_AGENT_ID;
    const activeNode = this.#activeAgentNode();
    const displayedNode = viewingChild
      ? this.#agentTree.find((node) => node.id === displayedId)
      : undefined;
    const childView: AgentTUIConversationView | undefined = !viewingChild
      ? undefined
      : this.#focusedChildView?.id === displayedId
        ? this.#focusedChildView.view
        : displayedNode === undefined
          ? undefined
          : {
              conversation: displayedNode.conversation,
              data: tuiSessionData(displayedNode.conversation),
              failures: [],
              working: displayedNode.status === "working",
            };
    const activeView = viewingChild ? childView : this.#view;
    const rootName = this.#agentTree[0]?.name ?? "main";
    const agentBreadcrumb =
      activeNode === undefined
        ? undefined
        : renderAgentBreadcrumb({
            rootName,
            agentName: activeNode.name,
            readOnly: activeNode.readOnly,
            working: activeView?.working === true || activeNode.status === "working",
            width,
            theme: this.#theme,
          });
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
      view: activeView,
      tasks: viewingChild ? this.#childBlocks.transcript.tasks : this.#blocks.transcript.tasks,
      taskPanelRows: (w) => this.#taskPanelRows(w),
      startupQueue: this.#startupQueue,
      flowlessStatus: this.#flowlessStatus,
      cancelRequested: viewingChild
        ? this.#cancellingAgents.has(displayedId)
        : this.#cancelRequested,
      inputActive: this.#inputActive,
      inputText: this.#inputText,
      inputCursor: this.#inputCursor,
      draft: this.#draft,
      caretVisible: this.#host.caretVisible,
      exitArmed: this.#exitArmed,
      promptPlaceholderActive: this.#promptPlaceholderActive,
      hasUserMessage: viewingChild ? true : this.#hasUserMessage,
      initialPromptPlaceholder: this.#initialPromptPlaceholder,
      inlineHint: viewingChild ? undefined : this.#typeahead.inlineHint(),
      typeaheadRows: viewingChild
        ? []
        : this.#typeahead.drawerRows(this.#inputText, this.#theme, width),
      turnClock: this.#turnClock,
      usage: viewingChild
        ? (activeView?.data.usage ?? { inputTokens: 0, outputTokens: 0 })
        : this.#usage(),
      lastTurnStats: viewingChild ? undefined : this.#lastTurnStats,
      assistantResponseStats: this.#assistantResponseStats,
      devBuildStatus: this.#logCapture.visibleDevBuildStatus,
      logLevelHintActive: this.#logCapture.logLevelHintActive,
      logs: this.#logCapture.mode,
      agentHeader: this.#agentHeader,
      vercelStatus: this.#vercelStatus,
      remoteConnection: this.#remoteConnection,
      agentSwitcherRows,
      agentBreadcrumb,
      agentReadOnly: activeNode?.readOnly === true,
    });
  }
}
