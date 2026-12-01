import { StringDecoder } from "node:string_decoder";
import type { DevDiagnostics } from "../diagnostics.js";

import type {
  AgentTUIInput,
  AgentTUIInputContext,
  AgentTUIInputQuestion,
  AgentTUIInputQuestionResponse,
  AgentTUIRenderer,
  AgentTUISessionOptions,
  AgentTUIToolApprovalRequest,
  AgentTUIToolApprovalResponse,
  CommandPresentation,
} from "./runner.js";
import type { AgentTUIConversationView, TokenUsage } from "./conversation-view.js";
import { ConversationTranscript, turnActivity, type TranscriptOptions } from "./transcript.js";
import { renderTaskPanelRows } from "./task-activity.js";
import { interruptedError } from "./errors.js";
import {
  argumentTypeaheadCompletion,
  argumentTypeaheadFor,
  argumentTypeaheadLoadingLabel,
  argumentTypeaheadQuery,
  moveArgumentTypeaheadSelection,
  renderArgumentSuggestions,
  selectedArgumentSuggestion,
  type ArgumentTypeaheadState,
  type PromptArgumentSuggestion,
} from "./argument-typeahead.js";
import {
  dismissTypeahead,
  inlineCommandHint,
  isTypeaheadOpen,
  moveTypeaheadSelection,
  renderCommandSuggestions,
  selectedTypeaheadCommand,
  typeaheadCompletion,
  typeaheadFor,
  type CommandTypeaheadState,
} from "./command-typeahead.js";
import {
  isPromptControlCommand,
  parsePromptCommand,
  promptCommandSpec,
  PROMPT_COMMANDS,
  type ArgumentTypeaheadCommand,
  type PromptCommandSpec,
} from "./prompt-commands.js";
import { renderTransientDrawer } from "./flow-drawer.js";
import type { SetupFlowInterrupt, SetupFlowRenderer } from "./setup-flow.js";
import type {
  AssistantResponseStatsMode,
  LogDisplayMode,
  SubagentDisplayMode,
  TerminalPartDisplayMode,
} from "./types.js";
import type { AgentInfoResult } from "#client/index.js";
import { initialPromptPlaceholder } from "./prompt-placeholder.js";
import type { LogRecord } from "#internal/logging.js";
import {
  parseDevRebuildLogLine,
  type DevRebuildLogUpdate,
} from "#internal/nitro/host/dev-watcher-log.js";
import { type Block, type DisplayBlock, renderAttentionRows, renderBlockLines } from "./blocks.js";
import { formatDevRebuildStatus, summarizeChangedFiles } from "./dev-rebuild-status.js";
import { buildAgentHeader } from "./agent-header.js";
import { detectMarkdownRendering } from "./markdown.js";
import {
  EMPTY_LINE,
  KillRing,
  PromptHistory,
  deleteForward,
  lineOf,
  movePromptLine,
  type LineState,
} from "./line-editor.js";
import { AltScreen, LiveRegion } from "#cli/ui/live-region.js";
import {
  clip,
  clipLiveRows,
  leadsWithGap,
  parseSandboxLogLine,
  previousBlockOf,
  promptInputRows,
  questionSectionId,
  resolveQuestionText,
  type PreviousBlock,
} from "./render-primitives.js";
import { copyTextToClipboard } from "./clipboard.js";
import type { TraceViewerOpenOptions, TraceViewerRenderer } from "./traces/trace-viewer-session.js";
import { TraceViewerSession } from "./traces/trace-viewer-session.js";
import { buildStatusLine, type DevBuildStatus } from "./status-line.js";
import { isLogVisible, nextLogDisplayMode } from "./log-display-mode.js";
import { setConsoleRecordSubscriber, type ConsoleRecord } from "../console-records.js";
import type { LogLevel } from "#internal/logging.js";
import { format } from "node:util";
import { createTheme, detectUnicode, type Theme } from "./theme.js";
import { stripAnsi, wrapVisibleLine, stripTerminalControls } from "#cli/ui/terminal-text.js";
import type { VercelStatusSnapshot } from "./vercel-status.js";
import type { RemoteConnectionSnapshot } from "./remote-connection.js";
import { groupToolBlocksForDisplay } from "./tool-block-groups.js";
import {
  fitQuestionPanel,
  inputContextLabel,
  renderQuestionPanel,
  renderQuestionPrompt,
} from "./question-panel.js";
import { TurnClock } from "./turn-clock.js";
import { MessageQueue, renderMessageQueueRows } from "./message-queue.js";
import { formatStoredDiagnostic, presentDiagnostic } from "./diagnostic-presentation.js";
import { selectIntentForKey } from "#setup/cli/select-state.js";
import {
  isProgressPulseVisible,
  PROGRESS_PULSE_ASCII_GLYPH,
  PROGRESS_PULSE_GLYPH,
} from "#cli/ui/live-row.js";
import { eveVersionTag } from "#cli/banner.js";
import { readGatewayServiceTier } from "#shared/gateway-service-tier.js";
import {
  formatAssistantResponseStats,
  formatTokenFlow,
  formatTurnDuration,
  isIncompleteOsc,
  isIncompletePaste,
  nextKey,
  sanitizePastedText,
  stripPasteStart,
  stripPromptControlCharacters,
  type TerminalKey,
} from "./stream-format.js";
import {
  BACKGROUND_COLOR_QUERY,
  parseBackgroundColorReply,
  type RgbColor,
} from "./terminal-background.js";

const ARGUMENT_CATALOG_LOADING_DELAY_MS = 500;

export type TerminalInput = {
  isTTY?: boolean;
  on(event: "data", listener: (chunk: Buffer) => void): TerminalInput;
  off(event: "data", listener: (chunk: Buffer) => void): TerminalInput;
  resume(): TerminalInput;
  pause(): TerminalInput;
  setRawMode?: (mode: boolean) => TerminalInput;
  emit?(
    event: "keypress",
    char: string,
    key: { name: string; ctrl?: boolean; sequence?: string },
  ): boolean;
};

export type TerminalOutput = {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean;
  on(event: "resize", listener: () => void): TerminalOutput;
  off(event: "resize", listener: () => void): TerminalOutput;
};

const STATUS_LINE_LEFT_PADDING = "  ";

const defaultAssistantResponseStats: AssistantResponseStatsMode = "tokensPerSecond";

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
  argumentSuggestions?: (
    command: ArgumentTypeaheadCommand,
  ) => Promise<readonly PromptArgumentSuggestion[]>;
  onExitRequest?: () => void;
};

type AgentHeaderOptions = {
  name: string;
  serverUrl: string;
  info?: AgentInfoResult;
  localDevelopment?: boolean;
};

const caretBlinkMs = 500;
const tickMs = 90;
const hitlDrawerChromeRows = 5;
const escFlushMs = 30;
const incompletePasteFlushMs = 1_000;
const logLevelHintMs = 5_000;
const devBuildProgressDelayMs = 250;
const devBuildLoadedStatusMs = 4_000;

const turnStatsMinDurationMs = 10_000;
const turnStatsMinInputTokens = 20_000;

type HitlReader<T> = {
  settle(value: T): void;
  interrupt(): void;
  paint(): void;
};

export class TerminalRenderer implements AgentTUIRenderer {
  readonly #input: TerminalInput;
  readonly #output: TerminalOutput;
  readonly #live: LiveRegion;
  readonly #altScreen: AltScreen;
  readonly #theme: Theme;
  readonly #renderMarkdown: boolean;
  readonly #tools: TerminalPartDisplayMode;
  readonly #reasoning: TerminalPartDisplayMode;
  readonly #subagents: SubagentDisplayMode;
  readonly #connectionAuth: TerminalPartDisplayMode;
  readonly #assistantResponseStats: AssistantResponseStatsMode;
  readonly #captureForeignOutput: boolean;
  readonly #diagnostics?: DevDiagnostics;
  readonly #availablePromptCommands: readonly PromptCommandSpec[];
  #logs: LogDisplayMode;

  #blocks: Block[] = [];
  readonly #blockById = new Map<string, Block>();
  #pendingCommandEcho: Block | undefined;
  readonly #committedIds = new Set<string>();
  readonly #transcriptBlocks: Block[] = [];

  #updateSequence = 0;
  readonly #transcript = new ConversationTranscript();
  #view?: AgentTUIConversationView;
  #conversationBlockIds = new Set<string>();
  readonly #steeredMessages: string[] = [];
  #agentHeader?: AgentHeaderOptions;
  #initialPromptPlaceholder = "Send a message…";
  #subagentNames?: readonly string[];
  #startupPhase?: "installing" | "starting" | "connecting" | "updating";
  #startupEditor?: LineState;
  #startupConsumer?: (key: TerminalKey) => void;
  #startupStartedAt = 0;
  #startupHeader?: { readonly name: string };
  #agentHeaderRendered = false;
  #agentHeaderBody?: string;
  readonly #committedTranscriptRows: string[] = [];

  #lastCommitted?: PreviousBlock;

  #vercelStatus?: VercelStatusSnapshot;
  #remoteConnection?: RemoteConnectionSnapshot;
  #inputText = "";
  #inputCursor = 0;
  readonly #promptHistory = new PromptHistory();
  readonly #killRing = new KillRing();
  #inputActive = false;
  #typeahead?: CommandTypeaheadState;
  #argumentTypeahead?: ArgumentTypeaheadState;
  readonly #argumentSuggestions?: TerminalRendererOptions["argumentSuggestions"];
  readonly #argumentCatalogs = new Map<
    ArgumentTypeaheadState["command"],
    | { kind: "loading"; visible: boolean }
    | { kind: "ready"; suggestions: readonly PromptArgumentSuggestion[] }
  >();
  readonly #argumentCatalogLoadingTimers = new Map<
    ArgumentTypeaheadState["command"],
    ReturnType<typeof setTimeout>
  >();
  #promptPlaceholderActive = false;
  #hasUserMessage = false;
  readonly #turnClock = new TurnClock();
  #lastTurnStats?: { elapsedMs: number } & TokenUsage;
  #draft: LineState = EMPTY_LINE;
  #applyDraft?: (next: LineState) => void;
  #cancelRequested = false;
  #rejectActiveReader?: (error: Error) => void;
  #flowlessStatus?: string;
  #title = "eve";
  #isInteractive = false;
  #everInteractive = false;
  #partingLinePrinted = false;
  #handingOff = false;
  #frameKept = false;
  #startupPreamble: readonly string[] = [];
  #pendingCommittedRows: string[] = [];
  #composerPending = false;
  #paintDeferred = false;
  #exitRequested = false;
  #exitArmed = false;
  #armExitOnNextPrompt = false;
  readonly #onExitRequest?: () => void;
  #caretVisible = true;
  #spinnerIndex = 0;
  #activityPulseStartedAtMs = Date.now();
  #caretTimer?: ReturnType<typeof setInterval>;
  #tickTimer?: ReturnType<typeof setInterval>;
  #logLevelHintTimer?: ReturnType<typeof setTimeout>;
  #logLevelHintActive = false;
  #consumeKey?: (key: TerminalKey) => void;
  #keyBuffer = "";
  #inputDecoder = new StringDecoder("utf8");
  #keyFlushTimer?: ReturnType<typeof setTimeout>;
  #onResize?: () => void;
  #painting = false;
  #stdioInherited = false;
  #paintAgain = false;
  #contextSize?: number;

  #restoreLogCapture?: () => void;
  #stdoutLogBuffer = "";
  #stderrLogBuffer = "";
  #delayedDevBuildError?: string;
  #devRebuild?: { id: string; summary: string };
  #devBuildStatus?: DevBuildStatus;
  #devBuildStatusVisible = false;
  #devBuildStatusTimer?: ReturnType<typeof setTimeout>;
  #devRebuildSequence = 0;
  #hitlDrawer?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  #transientPanel?: (width: number) => ReturnType<typeof renderTransientDrawer>;
  #transientPanelClose?: () => void;
  #setupFlowActive = false;
  #flowInterrupt?: (interrupt: SetupFlowInterrupt) => void;
  #flowIdleConsumer?: (key: TerminalKey) => void;
  #prompterActive = false;
  #flowLines: { text: string; tone: "info" | "success" | "warning" | "error" }[] = [];
  #setupAttention?: string;
  readonly #startupQueue = new MessageQueue();
  #sessionId?: string;
  #traceView?: TraceViewerSession;
  #terminalBackground?: RgbColor;
  readonly setupFlow: SetupFlowRenderer = {
    begin: () => {
      this.#setupFlowActive = true;
      this.#flowLines = [];
      this.#start();
      this.#paint();
    },
    end: () => {
      this.#setupFlowActive = false;
      this.#flowLines = [];
      this.#paint();
    },
    setStatus: (text) => this.#setFlowStatus(text),
    renderLine: (text, tone) => this.#renderFlowLine(text, tone),
    replaceContent: (content) => this.#replaceFlowContent(content),
    renderOutput: (text) => this.#renderFlowOutput(text),
    prompterStreams: () => ({
      input: this.#input,
      output: this.#output,
      onPromptStateChange: (active: boolean) => this.#setPrompterActive(active),
    }),
    withInheritedStdio: (task) => this.#withInheritedStdio(task),
    withExclusiveTerminal: (task) => this.#withInheritedStdio(task),
    waitForInterrupt: () => this.#waitForFlowInterrupt(),
  };

  readonly traceViewer: TraceViewerRenderer = {
    open: (options) => this.#openTraceViewer(options),
  };

  constructor(options?: TerminalRendererOptions) {
    this.#input = options?.input ?? process.stdin;
    this.#output = options?.output ?? process.stdout;
    this.#live = new LiveRegion(this.#output);
    this.#altScreen = new AltScreen(this.#output);
    this.#theme = createTheme({
      color: options?.color ?? true,
      unicode: options?.unicode ?? detectUnicode(),
    });
    this.#renderMarkdown = options?.renderMarkdown ?? detectMarkdownRendering();
    this.#tools = options?.tools ?? "auto-collapsed";
    this.#reasoning = options?.reasoning ?? "auto-collapsed";
    this.#subagents = options?.subagents ?? "collapsed";
    this.#connectionAuth = options?.connectionAuth ?? "full";
    this.#assistantResponseStats = options?.assistantResponseStats ?? defaultAssistantResponseStats;
    this.#contextSize = options?.contextSize;
    this.#captureForeignOutput = options?.captureForeignOutput ?? this.#output === process.stdout;
    this.#diagnostics = options?.diagnostics;
    this.#onExitRequest = options?.onExitRequest;
    this.#argumentSuggestions = options?.argumentSuggestions;
    this.#logs = options?.logs ?? "error";
    this.#availablePromptCommands = options?.availablePromptCommands ?? PROMPT_COMMANDS;
  }

  #syncTypeahead(text: string): void {
    this.#typeahead = typeaheadFor(this.#availablePromptCommands, text, this.#typeahead);
    const query = argumentTypeaheadQuery(text);
    if (query === undefined || this.#argumentSuggestions === undefined) {
      this.#argumentTypeahead = undefined;
      return;
    }
    const catalog = this.#argumentCatalogs.get(query.command);
    if (catalog === undefined) {
      this.#argumentCatalogs.set(query.command, { kind: "loading", visible: false });
      const command = query.command;
      this.#argumentCatalogLoadingTimers.set(
        command,
        setTimeout(() => {
          this.#argumentCatalogLoadingTimers.delete(command);
          const pending = this.#argumentCatalogs.get(command);
          if (pending?.kind !== "loading") return;
          this.#argumentCatalogs.set(command, { kind: "loading", visible: true });
          this.#paint();
        }, ARGUMENT_CATALOG_LOADING_DELAY_MS),
      );
      void this.#argumentSuggestions(command)
        .catch(() => [])
        .then((suggestions) => {
          const timer = this.#argumentCatalogLoadingTimers.get(command);
          if (timer !== undefined) clearTimeout(timer);
          this.#argumentCatalogLoadingTimers.delete(command);
          this.#argumentCatalogs.set(command, { kind: "ready", suggestions });
          if (this.#inputActive) this.#syncTypeahead(this.#inputText);
          this.#paint();
        });
      this.#argumentTypeahead = undefined;
      return;
    }
    if (catalog.kind === "loading") {
      this.#argumentTypeahead = undefined;
      return;
    }
    this.#argumentTypeahead = argumentTypeaheadFor(
      query,
      catalog.suggestions,
      this.#argumentTypeahead,
    );
  }

  #typeaheadDrawerRows(width: number): string[] {
    const query = argumentTypeaheadQuery(this.#inputText);
    const catalog = query === undefined ? undefined : this.#argumentCatalogs.get(query.command);
    if (catalog?.kind === "loading" && catalog.visible && query !== undefined) {
      return [
        clip(
          this.#theme.colors.dim(`Loading ${argumentTypeaheadLoadingLabel(query.command)}…`),
          width,
        ),
      ];
    }
    if (this.#argumentTypeahead !== undefined) {
      return renderArgumentSuggestions(this.#argumentTypeahead, this.#theme, width);
    }
    return this.#typeahead !== undefined && isTypeaheadOpen(this.#typeahead)
      ? renderCommandSuggestions(this.#typeahead, this.#theme, width)
      : [];
  }

  setStartupPhase(phase: "installing" | "starting" | "connecting" | "updating" | undefined): void {
    this.#startupPhase = phase;
    if (phase === undefined) this.#stopTicker();
    else this.#startTicker();
    this.#paint();
  }

  renderAgentHeader(options: AgentHeaderOptions): void {
    this.#startupHeader = undefined;
    this.#title = options.name;
    this.#agentHeader = options;
    this.#subagentNames = options.info?.subagents.local.map((subagent) => subagent.name);
    this.#initialPromptPlaceholder = initialPromptPlaceholder(
      options.info,
      options.localDevelopment === true,
    );
    this.#start();
    const body = this.#renderAgentHeaderRows().join("\n");
    if (this.#agentHeaderRendered) {
      if (body !== this.#agentHeaderBody) {
        this.#agentHeaderBody = body;
        this.#pushBlock({ kind: "agent-header", body, live: false });
      }
      this.#paint();
      return;
    }

    this.#agentHeaderRendered = true;
    this.#agentHeaderBody = body;
    this.#pendingCommittedRows.push(...this.#renderAgentHeaderRows());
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
    this.#startCaretBlink();
    this.#startTicker();
    this.#paint();

    const apply = (next: LineState) => {
      editor = next;
      this.#startupEditor = next;
      this.#showCaret();
      this.#syncInput(editor);
      this.#paint();
    };
    this.#startupConsumer = (key) => {
      const edited = this.#killRing.apply(editor, key, { multiline: true });
      if (edited !== undefined) {
        apply(edited);
        return;
      }
      if (key.type === "enter" && editor.text.trim().length > 0) {
        if (this.#startupQueue.enqueue(editor.text)) apply(EMPTY_LINE);
        return;
      }
      if (key.type === "ctrl-c") this.#onExitRequest?.();
    };
    this.#resumeStartupDraft();
  }

  resumeStartupInput(): void {
    this.#resumeStartupDraft();
  }

  #resumeStartupDraft(): void {
    if (this.#startupEditor === undefined || this.#startupConsumer === undefined) return;
    this.#clearKeyFlush();
    this.#syncInput(this.#startupEditor);
    this.#inputActive = true;
    this.#consumeKey = this.#startupConsumer;
    this.#attachInput();
  }

  finishStartupDraft(): { draft: string; queued: readonly string[] } {
    const result = {
      draft: this.#startupEditor?.text ?? this.#inputText,
      queued: this.#startupQueue.take(),
    };
    this.#startupEditor = undefined;
    this.#startupConsumer = undefined;
    this.#detachInput();
    this.#stopCaretBlink();
    this.#inputActive = false;
    this.#promptPlaceholderActive = false;
    if (this.#isInteractive) {
      this.#composerPending = true;
      queueMicrotask(() => this.#releaseComposerHold());
    }
    return result;
  }

  #releaseComposerHold(): void {
    if (!this.#composerPending) return;
    this.#composerPending = false;
    if (!this.#paintDeferred) return;
    this.#paintDeferred = false;
    this.#paint();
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
    this.#startCaretBlink();
    this.#paint();

    return await new Promise((resolve, reject) => {
      const signal = options?.signal;
      const release = () => {
        this.#applyDraft = undefined;
        signal?.removeEventListener("abort", onAbort);
        this.#typeahead = undefined;
        this.#argumentTypeahead = undefined;
        this.#inputActive = false;
        this.#stopCaretBlink();
        this.#detachInput();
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
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };
      const apply = (next: LineState) => {
        editor = next;
        this.#draft = next;
        this.#showCaret();
        this.#syncInput(editor);
        this.#syncTypeahead(next.text);
        this.#paint();
      };
      this.#applyDraft = apply;
      const recall = (entry: string | undefined) => {
        if (entry !== undefined) apply(lineOf(entry));
      };
      const interrupt = () => {
        this.#typeahead = undefined;
        this.#stopCaretBlink();
        this.#stop();
        reject(interruptedError());
      };
      const cancel = () => {
        this.#cancelRequested = true;
        finish({ type: "cancel" });
      };
      const openCommand = () =>
        this.#typeahead !== undefined && isTypeaheadOpen(this.#typeahead)
          ? this.#typeahead
          : undefined;
      const selection = () => {
        const open = this.#argumentTypeahead;
        if (open === undefined || open.suggestions.length === 0) return undefined;
        const selected = selectedArgumentSuggestion(open);
        return selected === undefined ? undefined : { open, selected };
      };
      const selectedCommand = () => {
        const open = openCommand();
        return open === undefined ? undefined : selectedTypeaheadCommand(open);
      };
      const moveSuggestion = (delta: 1 | -1): boolean => {
        const argument = selection();
        if (argument !== undefined) {
          this.#argumentTypeahead = moveArgumentTypeaheadSelection(argument.open, delta);
          this.#paint();
          return true;
        }
        const open = openCommand();
        if (open !== undefined) {
          this.#typeahead = moveTypeaheadSelection(open, delta);
          this.#paint();
          return true;
        }
        return false;
      };

      this.#consumeKey = (key) => {
        if (key.type !== "ctrl-c" && this.#exitArmed) {
          this.#exitArmed = false;
          this.#paint();
        }
        const edited = this.#killRing.apply(editor, key, { multiline: true });
        if (edited !== undefined) {
          apply(edited);
          return;
        }
        const working = this.#view?.working === true;
        switch (key.type) {
          case "up":
          case "ctrl-p":
            if (!moveSuggestion(-1)) {
              const moved = movePromptLine(editor, "up");
              if (moved !== undefined) apply(moved);
              else recall(this.#promptHistory.previous(editor.text));
            }
            break;
          case "down":
          case "ctrl-n":
            if (!moveSuggestion(1)) {
              const moved = movePromptLine(editor, "down");
              if (moved !== undefined) apply(moved);
              else recall(this.#promptHistory.next());
            }
            break;
          case "tab": {
            const argument = selection();
            if (argument !== undefined) {
              apply(lineOf(argumentTypeaheadCompletion(argument.open, argument.selected)));
              break;
            }
            const command = selectedCommand();
            if (command !== undefined) apply(lineOf(typeaheadCompletion(command)));
            break;
          }
          case "escape": {
            if (this.#argumentTypeahead !== undefined) {
              this.#argumentTypeahead = undefined;
              this.#paint();
              break;
            }
            const open = openCommand();
            if (open !== undefined) {
              this.#typeahead = dismissTypeahead(open);
              this.#paint();
              break;
            }
            if (working && !this.#cancelRequested) cancel();
            break;
          }
          case "enter": {
            const argument = selection();
            if (
              argument !== undefined &&
              argument.selected.next !== undefined &&
              argument.open.completed.length === 0
            ) {
              apply(lineOf(`${argumentTypeaheadCompletion(argument.open, argument.selected)} `));
              break;
            }
            const command = selectedCommand();
            if (
              argument === undefined &&
              command?.typeahead !== undefined &&
              this.#argumentSuggestions !== undefined
            ) {
              apply(lineOf(typeaheadCompletion(command)));
              break;
            }
            const prompt =
              argument !== undefined
                ? argumentTypeaheadCompletion(argument.open, argument.selected)
                : command !== undefined && parsePromptCommand(editor.text) === null
                  ? typeaheadCompletion(command).trimEnd()
                  : editor.text;
            if (prompt.trim().length === 0) break;
            if (promptCommandSpec(prompt)?.spec.history !== "omit") this.#promptHistory.add(prompt);
            this.#draft = EMPTY_LINE;
            this.#syncInput(EMPTY_LINE);
            if (isPromptControlCommand(prompt)) {
              this.#pushCommandEcho(stripTerminalControls(prompt.trim()));
              if (working && parsePromptCommand(prompt)?.type === "cancel") {
                this.#cancelRequested = true;
              }
            } else {
              this.#hasUserMessage = true;
              this.#diagnostics?.recordPrompt();
              if (working) this.#steeredMessages.push(prompt);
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
            this.#cycleLogDisplayMode();
            break;
          case "ctrl-r":
            this.#paint();
            break;
          case "ctrl-c":
            if (working) {
              if (!this.#cancelRequested) {
                cancel();
                break;
              }
              this.#cancelRequested = false;
              this.#armExitOnNextPrompt = true;
              finish({ type: "interrupt" });
              break;
            }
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
      };

      this.#attachInput();
    });
  }

  renderConversation(view: AgentTUIConversationView): void {
    const wasWorking = this.#view?.working === true;
    this.#view = view;
    if (view.conversation.messages.some((message) => message.role === "user")) {
      this.#hasUserMessage = true;
    }
    const projected = this.#transcript.project(view, this.#transcriptOptions());
    const ids = new Set<string>();
    for (const [index, block] of projected.entries()) {
      const id = block.id!;
      if (this.#committedIds.has(id)) continue;
      ids.add(id);
      const existing = this.#blockById.get(id);
      if (existing === block) continue;
      block.updateSeq = ++this.#updateSequence;
      if (existing !== undefined) {
        this.#blocks[this.#blocks.indexOf(existing)] = block;
        this.#blockById.set(id, block);
        continue;
      }
      if (block.kind === "user") {
        const steered = this.#steeredMessages.indexOf(block.body ?? "");
        if (steered !== -1) {
          this.#steeredMessages.splice(steered, 1);
          block.promptOrigin = "steer";
        }
      }
      this.#insertConversationBlock(block, projected.slice(index + 1));
    }
    for (const id of this.#conversationBlockIds) {
      if (!ids.has(id)) this.#removeBlock(id);
    }
    this.#conversationBlockIds = ids;
    if (view.working && !wasWorking) {
      if (!this.#turnClock.armed) this.#turnClock.arm(view.data.usage);
    } else if (!view.working && wasWorking) {
      this.#cancelRequested = false;
      if (this.#inputActive) this.#commitTurnStats();
    }
    this.#syncActivityTicker();
    this.#paint();
  }

  #insertConversationBlock(block: Block, following: readonly Block[]): void {
    const next = following.find((candidate) => this.#blockById.has(candidate.id!));
    const index = next === undefined ? -1 : this.#blocks.indexOf(this.#blockById.get(next.id!)!);
    if (index === -1) {
      this.#pushBlock(block);
      return;
    }
    if (block.id !== this.#devRebuild?.id) this.#settleDevRebuildStatus();
    this.#blocks.splice(index, 0, block);
    this.#blockById.set(block.id!, block);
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
    const requester = this.#transcript.taskLabel(this.#view.conversation, context.taskId);
    return inputContextLabel(
      requester === undefined ? context : { ...context, requester },
      this.#theme,
    );
  }

  #syncInput(state: LineState): void {
    this.#inputText = state.text;
    this.#inputCursor = state.cursor;
  }

  #openHitl<T>(
    drawer: (width: number) => ReturnType<typeof renderTransientDrawer>,
    consume: (key: TerminalKey, reader: HitlReader<T>) => void,
  ): Promise<T> {
    this.#hitlDrawer = drawer;
    this.#paint();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        this.#hitlDrawer = undefined;
        this.#detachInput();
        this.#paint();
        resolve(value);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        this.#hitlDrawer = undefined;
        this.#stopCaretBlink();
        this.#stop();
        reject(error);
      };
      this.#rejectActiveReader = fail;
      const reader: HitlReader<T> = {
        settle: finish,
        interrupt: () => fail(interruptedError()),
        paint: () => this.#paint(),
      };
      this.#consumeKey = (key) => consume(key, reader);
      this.#attachInput();
    });
  }

  #renderHitlDrawer(
    width: number,
    body: readonly string[],
    controls: readonly string[],
    context: AgentTUIInputContext | undefined,
  ): ReturnType<typeof renderTransientDrawer> {
    return renderTransientDrawer(
      body,
      controls,
      this.#theme,
      width,
      this.#inputContextLabel(context),
      false,
      "left",
    );
  }

  async readToolApproval(
    request: AgentTUIToolApprovalRequest,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIToolApprovalResponse> {
    this.#start(options);
    this.#inputActive = false;
    let approvalCursor = 0;
    const drawer = (width: number) =>
      this.#renderHitlDrawer(
        width,
        renderQuestionPanel(
          {
            prompt: request.prompt,
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            cursor: approvalCursor,
            allowFreeform: false,
            editor: EMPTY_LINE,
            caretVisible: false,
            maxRows: this.#height() - hitlDrawerChromeRows,
          },
          this.#theme,
          width,
        ),
        ["y yes · n no · Ctrl-C cancel"],
        request.context,
      );

    return await this.#openHitl<AgentTUIToolApprovalResponse>(drawer, (key, reader) => {
      const approve = () => reader.settle({ approved: true });
      const deny = () => reader.settle({ approved: false, reason: "Denied by user." });
      switch (key.type) {
        case "text": {
          if (key.framing !== "unframed") break;
          const value = key.value.toLowerCase();
          if (value === "y") approve();
          else if (value === "n") deny();
          break;
        }
        case "up":
        case "ctrl-p":
          approvalCursor = 0;
          reader.paint();
          break;
        case "down":
        case "ctrl-n":
          approvalCursor = 1;
          reader.paint();
          break;
        case "enter":
          if (approvalCursor === 0) approve();
          else deny();
          break;
        case "ctrl-r":
          reader.paint();
          break;
        case "ctrl-c":
          reader.interrupt();
          break;
        default:
          break;
      }
    });
  }

  async readInputQuestion(
    question: AgentTUIInputQuestion,
    options?: AgentTUISessionOptions,
  ): Promise<AgentTUIInputQuestionResponse | undefined> {
    this.#start(options);
    this.#inputActive = false;
    this.#promptPlaceholderActive = false;

    const optionList = question.options ?? [];
    const hasOptions = optionList.length > 0;
    const allowFreeform = question.allowFreeform === true || !hasOptions;
    const hasFreeformRow = allowFreeform && hasOptions;
    const totalRows = optionList.length + (hasFreeformRow ? 1 : 0);
    const sectionKey = questionSectionId(question.requestId);
    const title = stripTerminalControls(question.prompt);

    let cursorIndex = Math.max(
      0,
      optionList.findIndex((option) => option.id === question.initialOptionId),
    );
    let editor = EMPTY_LINE;

    const isOnFreeformRow = () => hasFreeformRow && cursorIndex === optionList.length;

    const selectDrawer = (width: number) =>
      this.#renderHitlDrawer(
        width,
        renderQuestionPanel(
          {
            prompt: title,
            options: optionList,
            cursor: cursorIndex,
            allowFreeform: hasFreeformRow,
            editor,
            caretVisible: this.#caretVisible,
            maxRows: this.#height() - hitlDrawerChromeRows,
          },
          this.#theme,
          width,
        ),
        ["↑/↓ move · enter to select · esc to dismiss"],
        question.context,
      );

    const textPanel = (width: number) => {
      const inputRows = promptInputRows({
        text: editor.text,
        cursor: editor.cursor,
        width: Math.max(1, width - 2),
        theme: this.#theme,
        caretVisible: this.#caretVisible,
        ghost: "",
        maxRows: 3,
      });
      if (inputRows.at(-1) === "") inputRows.pop();
      return this.#renderHitlDrawer(
        width,
        fitQuestionPanel(
          [
            ...renderQuestionPrompt(question.prompt, this.#theme, width),
            "",
            ...inputRows.map((row) => `  ${row}`),
          ],
          this.#height() - hitlDrawerChromeRows,
        ),
        ["Enter submit · Esc dismiss"],
        question.context,
      );
    };

    const syncFreeformCaret = () => {
      if (isOnFreeformRow()) {
        this.#startCaretBlink();
      } else {
        this.#stopCaretBlink();
        this.#showCaret();
      }
    };

    if (hasOptions) {
      this.#removeBlock(sectionKey);
      syncFreeformCaret();
    } else {
      this.#inputActive = true;
      this.#syncInput(editor);
      this.#startCaretBlink();
    }

    const settleQuestion = (body: string) => {
      this.#upsertBlock({
        id: sectionKey,
        kind: "question",
        title,
        body: `${this.#theme.colors.dim(this.#theme.glyph.elbow)}  ${body}`,
        preformatted: true,
        live: false,
      });
      this.#inputActive = false;
      this.#stopCaretBlink();
    };

    return await this.#openHitl<AgentTUIInputQuestionResponse | undefined>(
      (width) => (hasOptions ? selectDrawer(width) : textPanel(width)),
      (key, reader) => {
        const setEditor = (next: LineState) => {
          editor = next;
          this.#showCaret();
          if (!hasOptions) this.#syncInput(next);
          reader.paint();
        };
        const settle = (resolution: { optionId?: string; text?: string; label: string }) => {
          settleQuestion(stripTerminalControls(resolution.label));
          const response: AgentTUIInputQuestionResponse = {};
          if (resolution.optionId !== undefined) response.optionId = resolution.optionId;
          if (resolution.text !== undefined) response.text = resolution.text;
          reader.settle(response);
        };
        const dismiss = () => {
          settleQuestion(this.#theme.colors.dim("Skipped. The question stays open."));
          reader.settle(undefined);
        };
        const moveCursor = (delta: number) => {
          if (totalRows === 0) return;
          cursorIndex = (cursorIndex + delta + totalRows) % totalRows;
          syncFreeformCaret();
          reader.paint();
        };

        if (key.type === "ctrl-c") {
          const editing = !hasOptions || isOnFreeformRow();
          if (editing && editor.text.length > 0) {
            setEditor(EMPTY_LINE);
            return;
          }
          reader.interrupt();
          return;
        }
        if (key.type === "ctrl-r") {
          reader.paint();
          return;
        }

        if (hasOptions) {
          const textNavigation = selectIntentForKey(key, {
            textNavigation: !isOnFreeformRow(),
          });
          if (textNavigation?.kind === "move") {
            moveCursor(textNavigation.direction === "up" ? -1 : 1);
            return;
          }
          switch (key.type) {
            case "up":
            case "ctrl-p":
              moveCursor(-1);
              break;
            case "down":
            case "ctrl-n":
              moveCursor(1);
              break;
            case "enter": {
              if (isOnFreeformRow()) {
                const resolvedText = resolveQuestionText(editor.text, question);
                if (resolvedText !== undefined) settle(resolvedText);
                break;
              }
              const option = optionList[cursorIndex];
              if (option) settle({ optionId: option.id, label: option.label });
              break;
            }
            case "escape":
              if (isOnFreeformRow() && editor.text.length > 0) {
                setEditor(EMPTY_LINE);
                break;
              }
              dismiss();
              break;
            default: {
              if (isOnFreeformRow()) {
                const edited = this.#killRing.apply(editor, key);
                if (edited !== undefined) setEditor(edited);
              }
              break;
            }
          }
          return;
        }

        const edited = this.#killRing.apply(editor, key, { multiline: true });
        if (edited !== undefined) {
          setEditor(edited);
          return;
        }
        switch (key.type) {
          case "up":
          case "down": {
            const moved = movePromptLine(editor, key.type);
            if (moved !== undefined) setEditor(moved);
            break;
          }
          case "enter": {
            const resolvedText = resolveQuestionText(editor.text, question);
            if (resolvedText !== undefined) settle(resolvedText);
            break;
          }
          case "escape":
            if (editor.text.length > 0) {
              setEditor(EMPTY_LINE);
              break;
            }
            dismiss();
            break;
          default:
            break;
        }
      },
    );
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
    this.#blocks = [];
    this.#blockById.clear();
    this.#committedIds.clear();
    this.#lastCommitted = undefined;
    this.#committedTranscriptRows.length = 0;
    this.#transcriptBlocks.length = 0;
    this.#agentHeaderRendered = false;
    this.#agentHeaderBody = undefined;
    this.#clearConversationState();
    this.#hasUserMessage = false;
    this.#devRebuild = undefined;
    if (this.#isInteractive) {
      this.#live.clearAll();
      this.#paint();
    }
  }

  renderSessionBoundary(): void {
    this.#commitTurnStats();
    const stopped = this.#transcript.stopWorking(this.#transcriptOptions());
    for (const id of this.#conversationBlockIds) {
      const block = this.#blockById.get(id);
      if (block === undefined) continue;
      this.#blockById.delete(id);
      const index = this.#blocks.indexOf(block);
      const { id: _id, ...settled } = block;
      this.#blocks[index] = { ...settled, live: false };
    }
    for (const { id: _id, ...line } of stopped) this.#pushBlock(line);
    this.#committedIds.clear();
    this.#clearConversationState();

    const c = this.#theme.colors;
    const g = this.#theme.glyph;
    const body = c.dim(`${g.cornerOpen}${g.dash.repeat(2)} Session restarted, clear context.`);
    this.#pushBlock({ kind: "session-boundary", body, live: false });
    this.#paint();
  }

  #clearConversationState(): void {
    this.#transcript.reset();
    this.#view = undefined;
    this.#conversationBlockIds = new Set();
    this.#steeredMessages.length = 0;
    this.#cancelRequested = false;
    this.#turnClock.reset();
    this.#syncActivityTicker();
  }

  renderNotice(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    this.#pushBlock({ kind: "notice", body: content, live: false });
    this.#paint();
  }

  restoreDraft(text: string): void {
    const apply = this.#inputActive ? this.#applyDraft : undefined;
    if ((apply === undefined ? this.#draft.text : this.#inputText).length > 0) return;
    const line = lineOf(stripPromptControlCharacters(text));
    if (apply === undefined) this.#draft = line;
    else apply(line);
    this.renderNotice(
      "The turn was cancelled from outside this prompt, so its message is back in the input.",
    );
  }

  renderSetupWarning(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) {
      this.#clearSetupAttention();
      return;
    }
    this.#start();
    this.#setupAttention = content;
    this.#paint();
  }

  clearSetupWarning(): void {
    this.#clearSetupAttention();
  }

  #clearSetupAttention(): void {
    if (this.#setupAttention === undefined) return;
    this.#setupAttention = undefined;
    this.#paint();
  }

  renderCommandInvocation(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    this.#pushCommandEcho(content);
    this.#paint();
  }

  async #runTransientPanel<T>(
    render: (width: number) => ReturnType<typeof renderTransientDrawer>,
    onKey: (key: TerminalKey, close: (value: T) => void) => void,
    fallback: T,
  ): Promise<T> {
    this.#start();
    this.#inputActive = false;
    this.#transientPanel = render;
    this.#paint();
    return await new Promise<T>((resolve) => {
      const close = (value: T) => {
        this.#closeTransientPanel();
        resolve(value);
      };
      this.#transientPanelClose = () => resolve(fallback);
      this.#consumeKey = (key) => onKey(key, close);
      this.#attachInput();
    });
  }

  async choosePromptCommand(commands: readonly PromptCommandSpec[]): Promise<string | undefined> {
    let state = typeaheadFor(commands, "/");
    return this.#runTransientPanel<string | undefined>(
      (width) => {
        const rows = renderCommandSuggestions(state, this.#theme, width);
        const visible = Math.max(1, this.#height() - 7);
        const start = Math.max(
          0,
          Math.min(state.selectedIndex - visible + 1, rows.length - visible),
        );
        return renderTransientDrawer(
          rows.slice(start, start + visible),
          ["↑/↓ move · Enter select · Esc close"],
          this.#theme,
          width,
        );
      },
      (key, close) => {
        if (key.type === "up" || key.type === "ctrl-p") {
          state = moveTypeaheadSelection(state, -1);
          this.#paint();
        } else if (key.type === "down" || key.type === "ctrl-n") {
          state = moveTypeaheadSelection(state, 1);
          this.#paint();
        } else if (key.type === "enter") {
          const command = selectedTypeaheadCommand(state);
          close(command === undefined ? undefined : typeaheadCompletion(command));
        } else if (key.type === "escape" || key.type === "ctrl-c") {
          close(undefined);
        }
      },
      undefined,
    );
  }

  async showInfoPanel(text: string): Promise<void> {
    const plainText = stripAnsi(text);
    let scroll = 0;
    const infoRows = (width: number) =>
      plainText
        .split("\n")
        .flatMap((line) =>
          wrapVisibleLine(line, Math.max(1, width - 4)).map((part) => `  ${part}`),
        );
    await this.#runTransientPanel<void>(
      (width) => {
        const rows = infoRows(width);
        const visible = Math.max(1, this.#height() - 7);
        scroll = Math.min(scroll, Math.max(0, rows.length - visible));
        return renderTransientDrawer(
          rows.slice(scroll, scroll + visible),
          [rows.length > visible ? "↑/↓ scroll · Esc close" : "Esc to close"],
          this.#theme,
          width,
        );
      },
      (key, close) => {
        if (key.type === "up" || key.type === "ctrl-p") {
          scroll = Math.max(0, scroll - 1);
          this.#paint();
        } else if (key.type === "down" || key.type === "ctrl-n") {
          const visible = Math.max(1, this.#height() - 7);
          scroll = Math.min(scroll + 1, Math.max(0, infoRows(this.#width()).length - visible));
          this.#paint();
        } else if (key.type === "escape" || key.type === "ctrl-c" || key.type === "enter") {
          close(undefined);
        }
      },
      undefined,
    );
  }

  #closeTransientPanel(): void {
    this.#transientPanel = undefined;
    this.finishCommand({ kind: "dismiss" });
    this.#consumeKey = undefined;
    this.#transientPanelClose = undefined;
    this.#detachInput();
    this.#paint();
  }

  finishCommand(outcome: CommandPresentation): void {
    if (outcome.kind === "dismiss") {
      if (this.#removePendingCommandEcho()) this.#paint();
      return;
    }
    const echo = this.#settleCommandEcho(outcome.summary);
    if (echo !== undefined) echo.status = "done";
    const content = outcome.message === undefined ? "" : stripAnsi(outcome.message);
    if (content.trim().length === 0) {
      if (echo !== undefined) this.#paint();
      return;
    }
    this.#start();
    const result: Block = { kind: "result", body: content, live: false };
    this.#pushBlock(result);
    const echoIndex = echo === undefined ? -1 : this.#blocks.indexOf(echo);
    if (echoIndex !== -1) {
      this.#blocks.pop();
      this.#blocks.splice(echoIndex + 1, 0, result);
    }
    this.#paint();
  }

  #removePendingCommandEcho(): boolean {
    const block = this.#pendingCommandEcho;
    if (block === undefined) return false;
    this.#pendingCommandEcho = undefined;
    this.#blocks = this.#blocks.filter((candidate) => candidate !== block);
    return true;
  }

  #pushCommandEcho(body: string): void {
    if (this.#pendingCommandEcho !== undefined) this.#settleCommandEcho();
    const block: Block = { kind: "command", body, live: true };
    this.#pendingCommandEcho = block;
    this.#pushBlock(block);
  }

  #settleCommandEcho(summary?: string): Block | undefined {
    const block = this.#pendingCommandEcho;
    if (block === undefined) return undefined;
    this.#pendingCommandEcho = undefined;
    block.live = false;
    if (summary !== undefined) block.result = stripTerminalControls(summary);
    return block;
  }

  #setFlowStatus(status: string | undefined): void {
    const content = status === undefined ? undefined : stripTerminalControls(status);
    if (this.#inputActive || this.#view?.working === true) return;
    if (content === undefined) {
      this.#flowlessStatus = undefined;
      this.#stopTicker();
      this.#paint();
      return;
    }
    this.#start();
    this.#activityPulseStartedAtMs = Date.now();
    this.#startTicker();
    this.#flowlessStatus = content;
    this.#paint();
  }

  #renderFlowLine(text: string, tone: "info" | "success" | "warning" | "error"): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    this.#start();
    if (!this.#setupFlowActive) {
      this.#pushBlock({ kind: "flow", title: tone, body: content, live: false });
      this.#paint();
      return;
    }
    this.#flowLines.push({ text: content, tone });
    if (this.#flowLines.length > 6) this.#flowLines.shift();
    this.#paint();
  }

  #replaceFlowContent(content?: {
    headline: string;
    facts: readonly { label: string; value: string }[];
  }): void {
    if (content === undefined) return;
    this.#renderFlowLine(
      [content.headline, ...content.facts.map((fact) => `${fact.label}: ${fact.value}`)].join("\n"),
      "info",
    );
  }

  #renderFlowOutput(text: string): void {
    this.#renderFlowLine(text, "info");
  }

  #waitForFlowInterrupt(): {
    promise: Promise<SetupFlowInterrupt>;
    dispose(): void;
  } {
    let fire!: (interrupt: SetupFlowInterrupt) => void;
    const promise = new Promise<SetupFlowInterrupt>((resolve) => {
      fire = resolve;
    });
    this.#flowInterrupt = fire;
    this.#armFlowIdleTrap();
    return {
      promise,
      dispose: () => {
        if (this.#flowInterrupt !== fire) return;
        this.#flowInterrupt = undefined;
        this.#disarmFlowIdleTrap();
      },
    };
  }

  #setPrompterActive(active: boolean): void {
    this.#prompterActive = active;
    if (active) {
      this.#disarmFlowIdleTrap();
      return;
    }
    this.#armFlowIdleTrap();
  }

  #armFlowIdleTrap(): void {
    if (this.#flowInterrupt === undefined || this.#prompterActive) return;
    if (this.#startupEditor !== undefined) return;
    const consumer = (key: TerminalKey): void => {
      if (key.type !== "ctrl-c" && key.type !== "escape") return;
      if (key.type === "ctrl-c") this.#requestExit();
      const fire = this.#flowInterrupt;
      this.#flowInterrupt = undefined;
      this.#disarmFlowIdleTrap();
      fire?.(key.type);
    };
    this.#flowIdleConsumer = consumer;
    this.#clearKeyFlush();
    this.#consumeKey = consumer;
    this.#attachInput();
    this.#input.resume();
    if (this.#input.isTTY) this.#input.setRawMode?.(true);
  }

  #disarmFlowIdleTrap(): void {
    if (this.#flowIdleConsumer === undefined) return;
    if (this.#consumeKey === this.#flowIdleConsumer) {
      this.#detachInput();
      if (this.#input.isTTY) this.#input.setRawMode?.(false);
    }
    this.#flowIdleConsumer = undefined;
  }

  async #withInheritedStdio<T>(task: () => Promise<T>): Promise<T> {
    this.#stdioInherited = true;
    this.#keyBuffer = "";
    this.#clearKeyFlush();
    this.#detachInput();
    this.#clearTicker();
    this.#live.clear();
    this.#removeLogCapture();
    this.#altScreen.enter({ cursor: "visible", mouse: false });
    if (this.#input.isTTY) this.#input.setRawMode?.(false);
    this.#input.pause();
    this.#armFlowIdleTrap();
    try {
      return await task();
    } finally {
      this.#disarmFlowIdleTrap();
      this.#stdioInherited = false;
      this.#altScreen.exit();
      if (this.#input.isTTY) this.#input.setRawMode?.(true);
      this.#input.resume();
      this.#keyBuffer = "";
      this.#clearKeyFlush();
      this.#live.hideCursor();
      this.#installLogCapture();
      if (this.#startupEditor !== undefined) this.#resumeStartupDraft();
      else this.#syncActivityTicker();
      this.#live.reset();
      this.#paint();
    }
  }

  setSessionId(sessionId: string): void {
    this.#sessionId = sessionId;
  }

  shutdown(): void {
    this.#stop();
    for (const timer of this.#argumentCatalogLoadingTimers.values()) clearTimeout(timer);
    this.#argumentCatalogLoadingTimers.clear();
    if (this.#everInteractive && !this.#partingLinePrinted) {
      this.#partingLinePrinted = true;
      const session =
        this.#sessionId === undefined ? "" : ` ${this.#theme.glyph.dot} session ${this.#sessionId}`;
      this.#output.write(`${this.#theme.colors.dim(`${eveVersionTag()}${session}`)}\n`);
    }
  }

  handOff(committedRows?: readonly string[]): void {
    this.#handingOff = true;
    this.#partingLinePrinted = true;
    if (committedRows === undefined) return;
    this.#composerPending = false;
    this.#startupPreamble = [];
    this.#pendingCommittedRows.push(...committedRows);
    this.#paint();
    this.#frameKept = true;
  }

  requestInterrupt(): void {
    if (this.#prompterActive) {
      this.#input.emit?.("keypress", "\u0003", { name: "c", ctrl: true, sequence: "\u0003" });
    }
    this.#stop();
  }

  exitRequested(): boolean {
    return this.#exitRequested;
  }

  #requestExit(): void {
    this.#exitRequested = true;
    this.#onExitRequest?.();
  }

  async #openTraceViewer(options: TraceViewerOpenOptions): Promise<void> {
    if (this.#traceView !== undefined || !this.#isInteractive) return;
    const session = new TraceViewerSession({
      ...options,
      theme: this.#theme,
      dimensions: () => ({ width: this.#width(), height: this.#height() }),
      paint: (rows) => this.#altScreen.paint(rows, this.#height()),
      tracingDisabled: process.env.EVE_TRACES === "off",
      copyText: (text) => copyTextToClipboard(text, (chunk) => this.#altScreen.writeRaw(chunk)),
      terminalBackground: this.#terminalBackground,
    });
    this.#traceView = session;
    this.#altScreen.enter();
    if (this.#theme.color) this.#altScreen.writeRaw(BACKGROUND_COLOR_QUERY);
    await new Promise<void>((resolve) => {
      this.#traceViewClose = resolve;
      this.#consumeKey = (key) => {
        if (session.handleKey(key) === "close") this.#closeTraceViewer();
      };
      this.#attachInput();
      session.start();
    });
  }

  #closeTraceViewer(): void {
    const session = this.#traceView;
    if (session === undefined) return;
    this.#traceView = undefined;
    session.dispose();
    this.#detachInput();
    this.#altScreen.exit();
    this.#live.hideCursor();
    this.#paint();
    this.#live.showCursor();
    const resolve = this.#traceViewClose;
    this.#traceViewClose = undefined;
    resolve?.();
  }

  #traceViewClose?: () => void;

  #start(options?: AgentTUISessionOptions) {
    this.#title = options?.title ?? this.#title;

    if (this.#isInteractive) return;

    this.#isInteractive = true;
    this.#everInteractive = true;
    this.#live.reset();
    this.#live.hideCursor();
    this.#installLogCapture();

    if (this.#input.isTTY) {
      this.#input.setRawMode?.(true);
      this.#input.resume();
      this.#live.emitBracketedPaste(true);
    }

    this.#onResize = () => this.#paint();
    this.#output.on("resize", this.#onResize);
    process.on("exit", this.#onProcessExit);
  }

  readonly #onProcessExit = () => {
    if (!this.#isInteractive) return;
    this.#altScreen.exit();
    if (this.#input.isTTY) {
      this.#live.emitBracketedPaste(false);
      this.#input.setRawMode?.(false);
    }
    this.#live.showCursor();
  };

  #stop() {
    this.#hitlDrawer = undefined;
    const closeTransientPanel = this.#transientPanelClose;
    if (closeTransientPanel !== undefined) {
      this.#transientPanelClose = undefined;
      this.#transientPanel = undefined;
      this.finishCommand({ kind: "dismiss" });
      this.#consumeKey = undefined;
      closeTransientPanel();
    }
    this.#closeTraceViewer();
    const rejectReader = this.#rejectActiveReader;
    this.#rejectActiveReader = undefined;
    rejectReader?.(interruptedError());
    this.#detachInput();
    this.#stopCaretBlink();
    this.#clearTicker();
    if (this.#logLevelHintTimer !== undefined) {
      clearTimeout(this.#logLevelHintTimer);
      this.#logLevelHintTimer = undefined;
    }
    this.#logLevelHintActive = false;
    this.#clearDevBuildStatus();

    if (!this.#isInteractive) return;

    this.#settleDevRebuildStatus();
    this.#settleCommandEcho();
    for (const block of this.#blocks) {
      if (block.kind === "log" && block.id === undefined) block.live = false;
    }
    this.#composerPending = false;
    this.#paint();

    if (this.#frameKept) {
      this.#live.release();
    } else {
      this.#live.clear();
      this.#live.showCursor();
    }
    this.#removeLogCapture();
    if (!this.#handingOff) this.#live.newline();

    if (this.#input.isTTY) {
      this.#live.emitBracketedPaste(false);
      this.#input.setRawMode?.(false);
      this.#input.pause();
    }

    if (this.#onResize) {
      this.#output.off("resize", this.#onResize);
      this.#onResize = undefined;
    }
    process.off("exit", this.#onProcessExit);

    this.#isInteractive = false;
  }

  #attachInput() {
    this.#input.off("data", this.#feedRaw);
    this.#input.on("data", this.#feedRaw);
    if (this.#keyBuffer.length > 0) {
      queueMicrotask(() => {
        if (this.#consumeKey !== undefined && this.#keyBuffer.length > 0) {
          this.#drainKeys();
          this.#armKeyFlush();
        }
      });
    }
  }

  #detachInput() {
    this.#input.off("data", this.#feedRaw);
    this.#clearKeyFlush();
    this.#consumeKey = undefined;
  }

  readonly #feedRaw = (chunk: Buffer) => {
    this.#clearKeyFlush();
    this.#keyBuffer += this.#inputDecoder.write(chunk);
    this.#drainKeys();
    this.#armKeyFlush();
  };

  #armKeyFlush() {
    if (this.#keyBuffer === "\x1b") {
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== "\x1b") return;
        this.#keyBuffer = "";
        this.#dispatchKey({ type: "escape" });
      }, escFlushMs);
      this.#keyFlushTimer.unref?.();
      return;
    }
    if (isIncompletePaste(this.#keyBuffer)) {
      const stuck = this.#keyBuffer;
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== stuck) return;
        const value = sanitizePastedText(stripPasteStart(stuck));
        this.#keyBuffer = "";
        if (value.length > 0) {
          this.#dispatchKey({ type: "text", value, framing: "bracketed-paste" });
        }
      }, incompletePasteFlushMs);
      this.#keyFlushTimer.unref?.();
      return;
    }
    if (isIncompleteOsc(this.#keyBuffer)) {
      const stuck = this.#keyBuffer;
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== stuck) return;
        this.#keyBuffer = "";
      }, incompletePasteFlushMs);
      this.#keyFlushTimer.unref?.();
    }
  }

  #dispatchKey(key: TerminalKey): void {
    this.#killRing.interruptYank(key);
    this.#consumeKey?.(key);
  }

  #drainKeys() {
    while (this.#keyBuffer.length > 0) {
      const token = nextKey(this.#keyBuffer);
      if (token.incomplete) return;
      this.#keyBuffer = this.#keyBuffer.slice(token.consumed);
      if (token.key === undefined || token.key.type === "ignore") continue;
      if (token.key.type === "osc") {
        this.#handleOscReply(token.key.value);
        continue;
      }
      this.#dispatchKey(token.key);
    }
  }

  #handleOscReply(value: string): void {
    const background = parseBackgroundColorReply(value);
    if (background === undefined) return;
    this.#terminalBackground = background;
    this.#traceView?.setTerminalBackground(background);
  }

  #clearKeyFlush() {
    if (this.#keyFlushTimer) {
      clearTimeout(this.#keyFlushTimer);
      this.#keyFlushTimer = undefined;
    }
  }

  #startCaretBlink() {
    this.#stopCaretBlink();
    this.#showCaret();
    this.#caretTimer = setInterval(() => {
      this.#caretVisible = !this.#caretVisible;
      this.#paint();
    }, caretBlinkMs);
    this.#caretTimer.unref?.();
  }

  #stopCaretBlink() {
    if (this.#caretTimer) {
      clearInterval(this.#caretTimer);
      this.#caretTimer = undefined;
    }
    this.#caretVisible = true;
  }

  #showCaret() {
    this.#caretVisible = true;
  }

  #startTicker() {
    if (this.#stdioInherited) return;
    this.#clearTicker();
    this.#tickTimer = setInterval(() => {
      this.#spinnerIndex += 1;
      this.#paint();
    }, tickMs);
    this.#tickTimer.unref?.();
  }

  #stopTicker() {
    if (this.#hasLiveSessionActivity()) return;
    this.#clearTicker();
  }

  #clearTicker() {
    if (this.#tickTimer) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
  }

  #hasLiveSessionActivity(): boolean {
    return this.#view?.working === true || this.#transcript.tasks.length > 0;
  }

  #taskPanelRows(width: number, maxRows = Math.max(8, Math.floor(this.#height() / 2))): string[] {
    const tasks = this.#transcript.tasks;
    if (tasks.length === 0) return [];
    const working = this.#view?.working === true && this.#flowlessStatus === undefined;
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

  #syncActivityTicker(): void {
    if (this.#hasLiveSessionActivity()) {
      if (this.#tickTimer === undefined) {
        this.#activityPulseStartedAtMs = Date.now();
        this.#startTicker();
      }
    } else if (this.#startupPhase === undefined && this.#flowlessStatus === undefined) {
      this.#clearTicker();
    }
  }

  #pushBlock(block: Block) {
    if (block.id !== this.#devRebuild?.id) this.#settleDevRebuildStatus();
    block.updateSeq = ++this.#updateSequence;
    this.#blocks.push(block);
    if (block.id) this.#blockById.set(block.id, block);
  }

  #commitTurnStats(): void {
    const settled = this.#turnClock.settle(this.#usage());
    if (settled === undefined) return;
    this.#lastTurnStats = settled;
    this.#diagnostics?.reportStats();

    if (
      settled.elapsedMs <= turnStatsMinDurationMs &&
      settled.inputTokens <= turnStatsMinInputTokens
    ) {
      return;
    }

    let body = `Done in ${this.#turnStatsBody(settled)}`;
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

  renderError(title: string, message: string): void {
    this.#start();
    this.#addErrorBlock(title, message);
  }

  #addErrorBlock(
    title: string,
    content: string,
    extras: { detail?: string | undefined; hint?: string | undefined } = {},
  ) {
    const cleanTitle = stripTerminalControls(title);
    const cleanBody = stripTerminalControls(content);
    const cleanDetail =
      extras.detail === undefined ? undefined : stripTerminalControls(extras.detail);
    const cleanHint = extras.hint === undefined ? undefined : stripTerminalControls(extras.hint);
    const entry = {
      source: "workflow" as const,
      summary: `${cleanTitle}: ${cleanBody}`,
      detail: cleanDetail ?? cleanBody,
    };
    this.#diagnostics?.append(cleanHint === undefined ? entry : { ...entry, hint: cleanHint });
    const block: Block = {
      kind: "error",
      title: cleanTitle,
      body: cleanBody,
      live: false,
    };
    if (cleanHint !== undefined) block.hint = cleanHint;
    if (cleanDetail !== undefined) {
      block.detail =
        this.#diagnostics === undefined ? cleanDetail : `details: ${this.#diagnostics.displayPath}`;
    }
    this.#pushBlock(block);
    this.#paint();
  }

  #upsertBlock(block: Block) {
    if (block.id && this.#committedIds.has(block.id)) {
      return;
    }
    const existing = block.id ? this.#blockById.get(block.id) : undefined;
    if (existing) {
      Object.assign(existing, block);
      existing.updateSeq = ++this.#updateSequence;
      return;
    }
    this.#pushBlock(block);
  }

  #removeBlock(id: string) {
    this.#blocks = this.#blocks.filter((candidate) => candidate.id !== id);
    this.#blockById.delete(id);
  }

  #paint() {
    if (this.#stdioInherited) return;
    if (!this.#isInteractive || this.#frameKept) return;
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

  #renderBlockRows(
    groups: readonly { readonly display: DisplayBlock }[],
    width: number,
    initialPrevious: PreviousBlock | undefined,
  ): { rows: string[]; previous: PreviousBlock | undefined } {
    const rows: string[] = [];
    let previous = initialPrevious;
    for (const { display: block } of groups) {
      if (this.#isHiddenLog(block)) continue;
      rows.push(...this.#renderBlock(block, width, previous));
      previous = previousBlockOf(block);
    }
    return { rows, previous };
  }

  #paintNow() {
    if (this.#stdioInherited) return;
    if (!this.#isInteractive) return;
    if (this.#traceView !== undefined) {
      this.#traceView.repaint();
      return;
    }

    const width = this.#width();
    const footer = this.#footerRows(width);
    const startupHeader =
      this.#startupHeader === undefined
        ? []
        : [
            ...this.#startupPreamble.map((row) => clip(row, width)),
            ...this.#renderAgentHeaderRows(),
          ];
    const maxBlockRows = Math.max(0, this.#height() - startupHeader.length - footer.length);
    const committed: string[] = this.#pendingCommittedRows.splice(0);
    const groups = groupToolBlocksForDisplay(this.#blocks);
    let settled = 0;
    while (settled < groups.length && groups[settled]!.display.live === false) settled += 1;

    if (settled > 0) {
      const committedMembers = new Set(groups.slice(0, settled).flatMap((group) => group.members));
      this.#blocks = this.#blocks.filter((block) => !committedMembers.has(block));
    }
    for (const group of groups.slice(0, settled)) {
      for (const block of group.members) {
        this.#transcriptBlocks.push(block);
        if (block.id) {
          this.#committedIds.add(block.id);
          this.#blockById.delete(block.id);
        }
      }
    }
    const settledResult = this.#renderBlockRows(
      groups.slice(0, settled),
      width,
      this.#lastCommitted,
    );
    this.#lastCommitted = settledResult.previous;
    committed.push(...settledResult.rows);
    this.#committedTranscriptRows.push(...settledResult.rows);

    const liveResult = this.#renderBlockRows(groups.slice(settled), width, this.#lastCommitted);
    const liveRows = [
      ...startupHeader,
      ...clipLiveRows(liveResult.rows, maxBlockRows, width, this.#theme),
      ...footer,
    ];
    if (committed.length > 0) this.#live.flush(committed, liveRows);
    else this.#live.update(liveRows);
  }

  #replayTranscript(): void {
    if (!this.#isInteractive) return;
    const width = this.#width();
    const footer = this.#footerRows(width);
    const maxBlockRows = Math.max(0, this.#height() - footer.length);
    const { rows } = this.#renderBlockRows(
      groupToolBlocksForDisplay(this.#blocks),
      width,
      this.#lastCommitted,
    );
    this.#live.clearAll();
    this.#live.flush(
      [...this.#renderAgentHeaderRows(), ...this.#committedTranscriptRows],
      [...clipLiveRows(rows, maxBlockRows, width, this.#theme), ...footer],
    );
  }

  logDisplayMode(): LogDisplayMode {
    return this.#logs;
  }

  setLogDisplayMode(mode: LogDisplayMode): void {
    if (mode === this.#logs) return;
    this.#logs = mode;
    if (mode === "all") this.flushDelayedDevBuildErrors();
    this.#rebuildCommittedTranscript();
    if (this.#isInteractive) this.#replayTranscript();
  }

  flushDelayedDevBuildErrors(): void {
    const body = this.#delayedDevBuildError;
    if (body === undefined) return;
    this.#delayedDevBuildError = undefined;
    this.#pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
    this.#paint();
  }

  #cycleLogDisplayMode(): void {
    this.#logLevelHintActive = true;
    if (this.#logLevelHintTimer !== undefined) clearTimeout(this.#logLevelHintTimer);
    this.#logLevelHintTimer = setTimeout(() => {
      this.#logLevelHintActive = false;
      this.#logLevelHintTimer = undefined;
      this.#paint();
    }, logLevelHintMs);
    this.setLogDisplayMode(nextLogDisplayMode(this.#logs));
    this.#paint();
  }

  #rebuildCommittedTranscript(): void {
    const result = this.#renderBlockRows(
      groupToolBlocksForDisplay(this.#transcriptBlocks, { logCoalescing: "runs" }),
      this.#width(),
      undefined,
    );
    this.#committedTranscriptRows.length = 0;
    this.#committedTranscriptRows.push(...result.rows);
    this.#lastCommitted = result.previous;
  }

  #renderAgentHeaderRows(): string[] {
    const header = this.#agentHeader;
    const startup = this.#startupHeader;
    if (header === undefined && startup === undefined) return [];
    const input: Parameters<typeof buildAgentHeader>[0] = {
      name: header?.name ?? startup?.name,
      theme: this.#theme,
      width: this.#width(),
    };
    if (header?.info !== undefined) input.info = header.info;
    return buildAgentHeader(input);
  }

  #renderBlock(block: DisplayBlock, width: number, previous: PreviousBlock | undefined): string[] {
    const context: Parameters<typeof renderBlockLines>[3] = {
      renderMarkdown: this.#renderMarkdown,
      activityPulse: this.#progressPulseGlyph(
        this.#activityPulseStartedAtMs,
        this.#theme.unicode ? PROGRESS_PULSE_GLYPH : PROGRESS_PULSE_ASCII_GLYPH,
      ),
    };
    if (previous !== undefined) context.previous = previous;
    if (this.#setupFlowActive) context.setupFlowOpen = true;
    if (this.#transientPanel !== undefined) context.transientPanelOpen = true;
    const rows = renderBlockLines(block, width, this.#theme, context);
    if ((block.depth ?? 0) === 0 && leadsWithGap(block, previous)) {
      return ["", ...rows];
    }
    return rows;
  }

  #progressPulseGlyph(startedAtMs: number, glyph: string): string {
    return isProgressPulseVisible(Date.now() - startedAtMs) ? glyph : " ";
  }

  #footerRows(width: number): string[] {
    const c = this.#theme.colors;
    const rows: string[] = [""];

    if (this.#transientPanel !== undefined) {
      const drawer = this.#transientPanel(width);
      return [...drawer.rows, ...drawer.controls];
    }

    if (this.#hitlDrawer !== undefined) {
      const drawer = this.#hitlDrawer(width);
      const available = this.#height() - drawer.rows.length - drawer.controls.length - 1;
      const activity = available >= 4 ? this.#taskPanelRows(width, available + 1) : [];
      return [...activity.slice(0, -1), ...drawer.rows, ...drawer.controls].map((row) =>
        clip(row, width),
      );
    }

    if (this.#startupPhase === undefined && this.#setupAttention !== undefined) {
      rows.push(...renderAttentionRows(this.#setupAttention, width, this.#theme), "");
    }

    if (this.#setupFlowActive && this.#flowLines.length > 0) {
      for (const line of this.#flowLines) {
        const painted =
          line.tone === "error"
            ? c.red(line.text)
            : line.tone === "warning"
              ? c.yellow(line.text)
              : line.tone === "success"
                ? c.green(line.text)
                : c.dim(line.text);
        rows.push(clip(` ${painted}`, width));
      }
      rows.push("");
    }

    const working = this.#view?.working === true && this.#flowlessStatus === undefined;
    const taskRows = this.#taskPanelRows(width);
    if (taskRows.length > 0) {
      rows.push(...taskRows);
    }

    const queueRows = renderMessageQueueRows({
      view: this.#startupQueue.view(),
      width,
      theme: this.#theme,
    });
    if (queueRows.length > 0) rows.push(...queueRows, "");

    if (working) {
      if (taskRows.length === 0) rows.push(this.#streamingTurnBar(width));
      if (this.#cancelRequested) {
        rows.push(
          clip(
            `${c.yellow(this.#theme.glyph.dotActive)} ${c.dim("Cancelling turn… · Ctrl+C to stop waiting, then again to exit")}`,
            width,
          ),
        );
      }
      if (taskRows.length === 0 || this.#cancelRequested) rows.push("");
    }

    if (this.#inputActive) {
      const inlineHint =
        this.#typeahead !== undefined ? inlineCommandHint(this.#typeahead) : undefined;
      const typeaheadRows = this.#typeaheadDrawerRows(width);
      if (this.#exitArmed) {
        rows.push(clip(c.dim("Press Ctrl+C again to exit"), width), "");
      }
      const ghost = inlineHint ? c.dim(` ${inlineHint}`) : "";
      const statusRows: string[] = [];
      this.#pushStatusLine(statusRows, width);
      const maxPromptRows = Math.max(
        1,
        this.#height() -
          1 -
          rows.length -
          1 -
          typeaheadRows.length -
          statusRows.length -
          (typeaheadRows.length > 0 ? 2 : 0),
      );
      const promptRows: Parameters<typeof promptInputRows>[0] = {
        text: this.#inputText,
        cursor: this.#inputCursor,
        width,
        theme: this.#theme,
        caretVisible: this.#caretVisible,
        ghost,
        maxRows: maxPromptRows,
      };
      if (this.#promptPlaceholderActive && this.#inputText.length === 0) {
        promptRows.placeholder =
          this.#startupEditor !== undefined
            ? "Message · Enter to queue"
            : this.#hasUserMessage || working
              ? ""
              : this.#initialPromptPlaceholder;
      }
      const renderedPromptRows = promptInputRows(promptRows);
      if (typeaheadRows.length > 0 && renderedPromptRows.at(-1) === "") renderedPromptRows.pop();
      rows.push(...renderedPromptRows);
      if (typeaheadRows.length > 0) rows.push(c.dim(this.#theme.glyph.dash.repeat(width)));
      rows.push(...typeaheadRows);
      if (typeaheadRows.length > 0 && statusRows.length > 0) {
        rows.push(c.dim(this.#theme.glyph.dash.repeat(width)));
      }
      rows.push(...statusRows);
      return rows;
    }

    if (working || this.#draft.text.length > 0) {
      this.#pushDraftPrompt(rows, width, { inert: working, adjacent: taskRows.length > 0 });
      this.#pushStatusLine(rows, width);
      return rows;
    }

    if (this.#setupFlowActive) {
      if (rows.at(-1) !== "") rows.push("");
      return rows;
    }

    const statusText = this.#flowlessStatus ?? "Ready";
    const meta = this.#statusMeta();
    const icon = c.dim(this.#theme.glyph.dot);
    const line = meta
      ? `${icon} ${statusText}  ${c.dim(this.#theme.glyph.dot)}  ${meta}`
      : `${icon} ${statusText}`;
    rows.push(clip(line, width));
    this.#pushStatusLine(rows, width);
    return rows;
  }

  #streamingTurnBar(width: number): string {
    const c = this.#theme.colors;
    const startedAtMs = this.#turnClock.startedAtMs ?? Date.now();
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    const marker = elapsedMs % 1000 < 500 ? (this.#theme.unicode ? "•" : "*") : " ";
    const elapsed =
      elapsedMs < 1000 ? "0s" : formatTurnDuration(Math.floor(elapsedMs / 1000) * 1000);
    const activity =
      this.#view === undefined ? "Thinking" : turnActivity(this.#view, this.#transcript.tasks);
    const label = `${activity} (${elapsed})`;
    const { inputTokens, outputTokens } = this.#turnClock.usage(this.#usage());
    const tokens =
      inputTokens > 0 || outputTokens > 0
        ? c.dim(` (${formatTokenFlow({ inputTokens, outputTokens }, this.#theme.glyph)})`)
        : "";
    return clip(`${marker} ${label}${tokens}`, width);
  }

  #turnStatsBody(settled: { elapsedMs: number } & TokenUsage): string {
    const { inputTokens, outputTokens } = settled;
    const flow =
      inputTokens === 0 && outputTokens === 0
        ? ""
        : ` (${formatTokenFlow({ inputTokens, outputTokens }, this.#theme.glyph)})`;
    return `${formatTurnDuration(settled.elapsedMs)}${flow}`;
  }

  #pushDraftPrompt(
    rows: string[],
    width: number,
    options: { inert: boolean; adjacent?: boolean },
  ): void {
    if (!options.adjacent && rows.at(-1) !== "") rows.push("");
    const prompt: Parameters<typeof promptInputRows>[0] = {
      text: this.#draft.text,
      cursor: this.#draft.cursor,
      width,
      theme: this.#theme,
      caretVisible: true,
      ghost: "",
      maxRows: 4,
      inert: options.inert,
    };
    if (options.inert && this.#draft.text.length === 0) prompt.placeholder = "";
    rows.push(...promptInputRows(prompt));
  }

  #pushStatusLine(rows: string[], width: number): void {
    if (this.#startupPhase !== undefined) {
      const labels = {
        installing: "Installing dependencies…",
        starting: "Starting agent…",
        connecting: "Reading saved connection…",
        updating: "Loading selected model…",
      };
      const label = labels[this.#startupPhase];
      const pulse = this.#progressPulseGlyph(
        this.#startupStartedAt,
        this.#theme.unicode ? PROGRESS_PULSE_GLYPH : PROGRESS_PULSE_ASCII_GLYPH,
      );
      rows.push(clip(this.#theme.colors.dim(`${pulse} ${label}`), width));
      return;
    }
    const padding = this.#remoteConnection === undefined ? "" : STATUS_LINE_LEFT_PADDING;
    const contentWidth = Math.max(1, width - padding.length);
    const input: Parameters<typeof buildStatusLine>[0] = {
      theme: this.#theme,
      width: contentWidth,
    };
    if (this.#devBuildStatusVisible && this.#devBuildStatus !== undefined) {
      input.devBuild = this.#devBuildStatus;
    }
    if (this.#logLevelHintActive) input.logLevel = this.#logs;
    const agentModel = this.#agentHeader?.info?.agent.model;
    if (agentModel?.routing.kind === "dynamic") {
      const modelId = this.#view?.data.modelId;
      input.dynamicModel = true;
      if (modelId !== undefined) input.model = modelId;
    } else if (agentModel?.id !== undefined) input.model = agentModel.id;
    if (agentModel?.reasoning !== undefined && agentModel.reasoning !== "provider-default") {
      input.reasoning = agentModel.reasoning;
    }
    if (readGatewayServiceTier(agentModel?.providerOptions).kind === "priority") {
      input.fastMode = true;
    }
    const endpoint = agentModel?.endpoint;
    if (endpoint !== undefined) input.endpoint = endpoint;
    if (this.#vercelStatus !== undefined) input.vercel = this.#vercelStatus;
    if (this.#remoteConnection !== undefined) input.remote = this.#remoteConnection;
    const line = buildStatusLine(input);
    if (line !== undefined) rows.push(clip(`${padding}${line}`, width));
  }

  #statusMeta(): string {
    const c = this.#theme.colors;
    const parts: string[] = [];
    const turn = this.#lastTurnStats;
    const stats =
      turn === undefined
        ? undefined
        : formatAssistantResponseStats(
            {
              totalTokens: turn.inputTokens + turn.outputTokens,
              outputTokens: turn.outputTokens,
              tokensPerSecond:
                turn.elapsedMs > 0 ? turn.outputTokens / (turn.elapsedMs / 1000) : undefined,
            },
            this.#assistantResponseStats,
          );
    if (stats) parts.push(stats);
    return parts.length > 0 ? c.dim(parts.join(`  ${this.#theme.glyph.dot}  `)) : "";
  }

  #width(): number {
    return Math.max(20, this.#output.columns || 80);
  }

  #height(): number {
    return Math.max(8, this.#output.rows || 24);
  }

  #installLogCapture(): void {
    if (this.#restoreLogCapture !== undefined || !this.#captureForeignOutput) return;

    this.#stdoutLogBuffer = "";
    this.#stderrLogBuffer = "";

    const capture = (target: NodeJS.WriteStream, source: "stdout" | "stderr"): (() => void) => {
      const original = target.write.bind(target);
      target.write = ((
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ): boolean => {
        const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        this.#handleForeignOutput(source, chunkToString(chunk, encoding));
        done?.();
        return true;
      }) as typeof target.write;
      return () => {
        target.write = original;
      };
    };

    const consoleMethods = ["error", "warn", "log", "info", "debug"] as const;
    const originals = consoleMethods.map((method) => [method, console[method]] as const);
    for (const method of consoleMethods) {
      console[method] = (...args: unknown[]) =>
        this.#displayConsoleRecord({
          level: method === "log" ? "info" : method,
          text: format(...args),
        });
    }
    setConsoleRecordSubscriber((record) => this.#displayConsoleRecord(record));
    const restoreStdout = capture(process.stdout, "stdout");
    const restoreStderr = capture(process.stderr, "stderr");
    this.#diagnostics?.subscribeLogRecords((record) => this.#displayLogRecord(record));
    this.#restoreLogCapture = () => {
      this.#diagnostics?.unsubscribeLogRecords();
      setConsoleRecordSubscriber(undefined);
      for (const [method, original] of originals) console[method] = original;
      restoreStdout();
      restoreStderr();
    };
  }

  #removeLogCapture(): void {
    const restore = this.#restoreLogCapture;
    if (restore === undefined) return;
    this.#restoreLogCapture = undefined;
    restore();

    if (this.#stdoutLogBuffer.length > 0) {
      this.#diagnostics?.append({ source: "stdout", detail: this.#stdoutLogBuffer });
      if (this.#shouldRenderLog()) process.stdout.write(`${this.#stdoutLogBuffer}\n`);
      this.#stdoutLogBuffer = "";
    }
    if (this.#stderrLogBuffer.length > 0) {
      this.#diagnostics?.append({ source: "stderr", detail: this.#stderrLogBuffer });
      if (this.#shouldRenderLog()) process.stderr.write(`${this.#stderrLogBuffer}\n`);
      this.#stderrLogBuffer = "";
    }
  }

  #displayLogRecord(record: LogRecord): void {
    const fieldsText = record.fields === undefined ? "" : ` ${JSON.stringify(record.fields)}`;
    this.#handleCapturedStderr(
      `[eve:${record.namespace}] ${record.message}${fieldsText}`,
      record.level,
    );
    this.#paint();
  }

  #displayConsoleRecord(record: ConsoleRecord): void {
    const source = record.level === "error" || record.level === "warn" ? "stderr" : "stdout";
    this.#diagnostics?.append({ source, level: record.level, detail: record.text });
    if (source === "stderr") this.#handleCapturedStderr(stripAnsi(record.text), record.level);
    else this.#handleCapturedStdout(stripAnsi(record.text), record.level);
    this.#paint();
  }

  #handleForeignOutput(source: "stdout" | "stderr", text: string): void {
    const combined = (source === "stdout" ? this.#stdoutLogBuffer : this.#stderrLogBuffer) + text;
    if (source === "stdout" && parseDevRebuildLogLine(combined.trimEnd()) !== undefined) {
      this.#stdoutLogBuffer = "";
      this.#diagnostics?.append({ source, detail: combined.trimEnd() });
      this.#handleCapturedStdout(combined.trimEnd());
      this.#paint();
      return;
    }
    const lastNewline = combined.lastIndexOf("\n");
    const remainder = lastNewline === -1 ? combined : combined.slice(lastNewline + 1);

    if (source === "stdout") {
      this.#stdoutLogBuffer = remainder;
    } else {
      this.#stderrLogBuffer = remainder;
    }

    if (lastNewline === -1) return;

    const content = stripAnsi(combined.slice(0, lastNewline)).replace(/\s+$/u, "");
    if (content.trim().length === 0) return;

    this.#diagnostics?.append({ source, detail: content });
    if (source === "stdout") this.#handleCapturedStdout(content);
    else this.#handleCapturedStderr(content);
    this.#paint();
  }

  #handleCapturedStdout(content: string, logLevel?: LogLevel): void {
    let pending: string[] = [];
    const flushPending = () => {
      if (pending.length === 0) return;
      const body = pending.join("\n");
      pending = [];
      if (body.trim().length === 0) return;
      this.#pushBlock({ kind: "log", title: "stdout", logLevel, body, live: false });
    };

    for (const line of content.split("\n")) {
      const sandboxMessage = parseSandboxLogLine(line.trimEnd());
      if (sandboxMessage !== undefined) {
        flushPending();
        this.#pushBlock({ kind: "sandbox", logLevel, body: sandboxMessage, live: false });
        continue;
      }

      const update = parseDevRebuildLogLine(line.trimEnd());
      if (update === undefined) {
        pending.push(line);
        continue;
      }
      flushPending();
      this.#applyDevRebuildUpdate(update, line.trimEnd());
    }
    flushPending();
  }

  #handleCapturedStderr(content: string, logLevel?: LogLevel): void {
    const lines = content.split("\n");
    const failedIndex = lines.findIndex((line) => {
      return parseDevRebuildLogLine(line.trimEnd())?.kind === "failed";
    });
    if (failedIndex === -1) {
      if (this.#diagnostics === undefined) {
        this.#pushBlock({ kind: "log", title: "stderr", logLevel, body: content, live: false });
        return;
      }
      const presentation = presentDiagnostic(content, this.#diagnostics.displayPath);
      if (presentation.kind === "inline") {
        this.#pushBlock({
          kind: "log",
          title: "stderr",
          logLevel,
          body: presentation.text,
          live: false,
        });
        return;
      }
      this.#pushBlock({
        kind: "log",
        title: "stderr",
        body: formatStoredDiagnostic(presentation),
        logVisibility: "summary",
        logLevel,
        live: false,
      });
      this.#pushBlock({
        kind: "log",
        title: "stderr",
        body: content,
        logVisibility: "all-only",
        logLevel,
        live: false,
      });
      return;
    }

    const previous = lines.slice(0, failedIndex).join("\n");
    if (previous.trim().length > 0) {
      this.#pushBlock({ kind: "log", title: "stderr", logLevel, body: previous, live: false });
    }
    const failedBody = lines.slice(failedIndex).join("\n");
    this.#handleDevRebuildFailure(failedBody);
  }

  #handleDevRebuildFailure(body: string): void {
    this.#clearDevBuildStatus();
    if (this.#logs === "all") {
      if (body.trim().length === 0) return;
      this.#pushBlock({ kind: "log", title: "stderr", logLevel: "error", body, live: false });
      return;
    }
    this.#delayedDevBuildError = body;
  }

  #applyDevRebuildUpdate(update: DevRebuildLogUpdate, line: string): void {
    const cycle = this.#activeDevRebuildCycle();

    if (update.kind === "failed") {
      this.#handleDevRebuildFailure(line);
      return;
    }

    if (update.kind === "rebuilding") {
      const summary = summarizeChangedFiles(update.events, update.more);
      this.#setDevBuildStatus({ phase: "building", summary });
      if (cycle !== undefined) {
        cycle.state.summary = summary;
        cycle.block.body = formatDevRebuildStatus(summary, "rebuilding");
        return;
      }
      const id = `dev-rebuild:${this.#devRebuildSequence}`;
      this.#devRebuildSequence += 1;
      this.#devRebuild = { id, summary };
      this.#pushBlock({
        kind: "log",
        id,
        title: "stdout",
        body: formatDevRebuildStatus(summary, "rebuilding"),
        live: true,
      });
      return;
    }

    const summary = cycle?.state.summary ?? this.#devBuildStatus?.summary;
    if (summary !== undefined) this.#setDevBuildStatus({ phase: "complete", summary });
    if (cycle !== undefined) {
      cycle.block.body = formatDevRebuildStatus(cycle.state.summary, update.kind);
      if (update.kind === "rebuilt") this.#delayedDevBuildError = undefined;
      return;
    }
    if (update.kind === "rebuilt") this.#delayedDevBuildError = undefined;
    this.#pushBlock({ kind: "log", title: "stdout", body: line, live: false });
  }

  #setDevBuildStatus(status: DevBuildStatus): void {
    if (this.#devBuildStatusTimer !== undefined) clearTimeout(this.#devBuildStatusTimer);
    this.#devBuildStatus = status;
    this.#devBuildStatusVisible = status.phase === "complete";
    this.#devBuildStatusTimer = setTimeout(
      () => {
        if (status.phase === "building") {
          this.#devBuildStatusVisible = true;
          this.#devBuildStatusTimer = undefined;
        } else {
          this.#clearDevBuildStatus();
        }
        this.#paint();
      },
      status.phase === "building" ? devBuildProgressDelayMs : devBuildLoadedStatusMs,
    );
  }

  #clearDevBuildStatus(): void {
    if (this.#devBuildStatusTimer !== undefined) clearTimeout(this.#devBuildStatusTimer);
    this.#devBuildStatus = undefined;
    this.#devBuildStatusVisible = false;
    this.#devBuildStatusTimer = undefined;
  }

  #activeDevRebuildCycle(): { state: { id: string; summary: string }; block: Block } | undefined {
    const state = this.#devRebuild;
    if (state === undefined) return undefined;
    const block = this.#blockById.get(state.id);
    if (block === undefined || block.live !== true) return undefined;
    return { state, block };
  }

  #settleDevRebuildStatus(): void {
    const active = this.#devRebuild;
    if (active === undefined) return;
    this.#devRebuild = undefined;
    const block = this.#blockById.get(active.id);
    if (block !== undefined) block.live = false;
  }

  #shouldRenderLog(level?: LogLevel): boolean {
    return isLogVisible(this.#logs, level);
  }

  #isHiddenLog(block: Block): boolean {
    if (block.kind === "sandbox") return !this.#shouldRenderLog(block.logLevel);
    if (block.kind !== "log") return false;
    if (block.logVisibility === "summary" && this.#logs === "all") return true;
    if (block.logVisibility === "all-only") return this.#logs !== "all";
    return !this.#shouldRenderLog(block.logLevel);
  }
}

function chunkToString(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  return typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding);
}
