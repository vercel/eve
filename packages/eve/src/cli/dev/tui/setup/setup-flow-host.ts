import {
  initialSelectState,
  reduceSelect,
  searchActionQuery,
  selectValueAtCursor,
  type SelectState,
} from "#setup/cli/select-state.js";
import type { SelectNotice } from "#setup/prompter.js";
import { stripTerminalControls } from "#shared/terminal-text.js";
import { toErrorMessage } from "#shared/errors.js";

import type { Block } from "../transcript/block-types.js";
import { renderFlowDrawer, type renderTransientDrawer } from "../modals/flow-drawer.js";
import { progressPulseGlyph, type StartupPhase } from "../session/footer.js";
import { formatTurnDuration } from "../session/format-metrics.js";
import type { TerminalKey } from "../terminal/key-stream.js";
import {
  applyLineEditorKey,
  lineOf,
  type KillRing,
  type LineState,
} from "../terminal/line-editor.js";
import type {
  SetupEditableSelectResult,
  SetupFlowInterrupt,
  SetupFlowRenderer,
  SetupSelectRequest,
  SetupSelectResult,
} from "./setup-flow.js";
import {
  renderAcknowledgeQuestion,
  renderSelectQuestion,
  renderTextQuestion,
  type FlowPanelContent,
  type FlowPanelLine,
  type FlowPanelStatus,
  type SetupPanelOption,
  type SetupSelectPanelState,
} from "./setup-panel.js";
import { reduceSetupSelectInput, setupSelectionIntent } from "./setup-selection-input.js";
import type { KeyConsumerHandle, TerminalHost } from "../terminal/terminal-host.js";
import type { Theme } from "../terminal/theme.js";

type SetupOptionPanelState = Exclude<SetupSelectPanelState, { kind: "actions" }>;

type SetupFlowStatusState = { text: string; startedAtMs: number };

interface SetupFlowState {
  title: string;
  startedAtMs: number;
  lines: FlowPanelLine[];
  summary?: { headline: string; facts: readonly { label: string; value: string }[] };
  status?: SetupFlowStatusState;
  preview?: string;
  outputBuffer: string[];
  question?: (width: number) => string[];
  questionTitle?: string;
  taskListLineStart?: number;
  hideLinesWhileQuestion?: boolean;
  implicit?: boolean;
}

const FLOW_OUTPUT_BUFFER_CAP = 40;

function isMultiSelectRequest(
  options: SetupSelectRequest,
): options is Extract<SetupSelectRequest, { kind: "multi" | "searchable-multi" }> {
  return options.kind === "multi" || options.kind === "searchable-multi";
}

function moveActionCursor(
  cursor: number | undefined,
  direction: "up" | "down",
  actionCount: number,
): number | undefined {
  if (actionCount === 0) return undefined;
  if (cursor === undefined) return direction === "down" ? 0 : actionCount - 1;
  const delta = direction === "down" ? 1 : -1;
  return (cursor + delta + actionCount) % actionCount;
}

export interface SetupFlowHostContext {
  readonly host: TerminalHost;
  readonly theme: Theme;
  readonly killRing: KillRing;
  readonly ensureStarted: () => void;
  readonly paint: () => void;
  readonly pushBlock: (block: Block) => void;
  readonly setInputActive: (active: boolean) => void;
  readonly isInputActive: () => boolean;
  readonly isWorking: () => boolean;
  readonly hasStartupEditor: () => boolean;
  readonly resumeStartupDraft: () => void;
  readonly stopTickerIfIdle: () => void;
  readonly onRequestExit: () => void;
  readonly setFlowlessStatus: (text: string | undefined) => void;
}

export class SetupFlowHost {
  readonly #ctx: SetupFlowHostContext;
  #flow?: SetupFlowState;
  #flowInterrupt?: (interrupt: SetupFlowInterrupt) => void;
  #flowIdleKeyHandle?: KeyConsumerHandle;

  readonly renderer: SetupFlowRenderer;

  constructor(ctx: SetupFlowHostContext) {
    this.#ctx = ctx;
    this.renderer = {
      begin: (title) => this.#begin(title),
      end: (options) => this.#end(options?.preserveDiagnostics ?? true),
      readSelect: (options) => this.#readSelect(options),
      readEditableSelect: (options) => this.#readEditableSelect(options),
      readText: (options) => this.#readText(options),
      readAcknowledge: (options) => this.#readAcknowledge(options),
      readChoice: (options) => this.#readChoice(options),
      setStatus: (text) => this.#setStatus(text),
      renderLine: (text, tone) => this.#renderLine(text, tone),
      replaceContent: (content) => this.#replaceContent(content),
      renderOutput: (text) => this.#renderOutput(text),
      waitForInterrupt: (options) => this.#waitForInterrupt(options),
    };
  }

  get active(): boolean {
    return this.#flow !== undefined;
  }

  get statusText(): string | undefined {
    return this.#flow?.status?.text;
  }

  get lines(): readonly FlowPanelLine[] | undefined {
    return this.#flow?.lines;
  }

  fireInterrupt(kind: SetupFlowInterrupt): boolean {
    if (this.#flowInterrupt === undefined) return false;
    this.#flowInterrupt(kind);
    return true;
  }

  renderDrawer(
    width: number,
    startupPhase: StartupPhase | undefined,
  ): ReturnType<typeof renderTransientDrawer> | undefined {
    const flow = this.#flow;
    if (flow === undefined) return undefined;
    if (this.#ctx.hasStartupEditor() && flow.question === undefined) return undefined;

    const indicator = { glyph: progressPulseGlyph(flow.startedAtMs, this.#ctx.theme.unicode) };
    let status: FlowPanelStatus | undefined;
    if (flow.status !== undefined) {
      const { startedAtMs, ...flowStatus } = flow.status;
      const elapsedMs = Date.now() - startedAtMs;
      const elapsed = elapsedMs >= 5_000 ? ` ${formatTurnDuration(elapsedMs)}` : "";
      status = { ...flowStatus, text: `${flowStatus.text}${elapsed}`, indicator };
    } else if (startupPhase === "installing") {
      status = { text: "Installing dependencies…", indicator };
    }

    let content: FlowPanelContent;
    if (flow.question !== undefined) {
      const rows = flow.question(width);
      content =
        status !== undefined
          ? { kind: "question", title: flow.questionTitle, rows, status }
          : { kind: "question", title: flow.questionTitle, rows };
    } else if (status !== undefined) {
      content =
        flow.preview !== undefined
          ? { kind: "status", status, preview: flow.preview }
          : { kind: "status", status };
    } else if (flow.preview !== undefined) {
      content = { kind: "preview", text: flow.preview, indicator };
    } else {
      content = { kind: "idle", indicator };
    }

    return renderFlowDrawer(
      {
        title: flow.title,
        lines:
          flow.summary === undefined
            ? flow.hideLinesWhileQuestion === true
              ? []
              : flow.lines
            : [
                { text: flow.summary.headline, tone: "success" },
                ...flow.summary.facts.map((fact) => ({
                  text: `${fact.label}: ${fact.value}`,
                  tone: "info" as const,
                })),
              ],
        content,
      },
      this.#ctx.theme,
      width,
    );
  }

  #begin(title: string): void {
    this.#ctx.ensureStarted();
    if (!this.#ctx.hasStartupEditor()) this.#ctx.setInputActive(false);
    this.#flow = {
      title: stripTerminalControls(title),
      startedAtMs: Date.now(),
      lines: [],
      outputBuffer: [],
    };
    this.#ctx.host.startTicker();
    this.#ctx.paint();
  }

  #end(preserveDiagnostics: boolean): void {
    this.#flowInterrupt = undefined;
    this.#disarmIdleTrap();
    const flow = this.#flow;
    if (flow === undefined) return;
    this.#flow = undefined;
    if (this.#ctx.hasStartupEditor()) this.#ctx.resumeStartupDraft();
    else this.#ctx.stopTickerIfIdle();

    if (preserveDiagnostics) {
      let evidence: string[] = [];
      for (const line of flow.lines) {
        if (line.evidence === true) {
          evidence.push(line.text);
          continue;
        }
        if (line.tone === "warning" || line.tone === "error") {
          if (evidence.length > 0) {
            this.#ctx.pushBlock({
              kind: "flow",
              title: "info",
              body: evidence.join("\n"),
              live: false,
            });
          }
          this.#ctx.pushBlock({ kind: "flow", title: line.tone, body: line.text, live: false });
        }
        evidence = [];
      }
    }
    this.#ctx.paint();
  }

  async #readSelect(opts: SetupSelectRequest): Promise<SetupSelectResult> {
    const flow = this.#beginQuestion(opts.message);
    const multiple = isMultiSelectRequest(opts);
    const searchAction = opts.kind === "search" ? opts.searchAction : undefined;
    const searchableField = opts.kind === "search" && opts.layout === undefined;
    let selectOptions: readonly SetupPanelOption[] = opts.options;

    const initial: Parameters<typeof initialSelectState>[0] = {
      options: selectOptions,
      searchAction,
      submitRow: multiple,
    };
    if ("initialValue" in opts && opts.initialValue !== undefined) {
      initial.defaultValue = opts.initialValue;
    }
    if ("initialValues" in opts && opts.initialValues !== undefined) {
      initial.initialValues = opts.initialValues;
    }
    let select: SelectState = initialSelectState(initial);
    let error: string | undefined;
    let loading = false;
    let searchVersion = 0;

    const isCurrentSearch = (version: number): boolean => version === searchVersion;
    const clearSearch = (): void => {
      searchVersion += 1;
      loading = false;
      select = reduceSelect(
        select,
        { type: "clear" },
        { options: selectOptions, searchAction, submitRow: multiple },
      );
      this.#ctx.paint();
    };
    const loadSearch = async (
      query: string,
      load: (query: string) => Promise<readonly SetupPanelOption[]>,
    ): Promise<void> => {
      loading = true;
      error = undefined;
      const version = ++searchVersion;
      this.#ctx.paint();

      try {
        const options = await load(query);
        if (!isCurrentSearch(version)) return;
        const filter = select.filter;
        selectOptions = options;
        select = {
          ...initialSelectState({ options, searchAction, submitRow: multiple }),
          filter,
        };
      } catch (reason) {
        if (isCurrentSearch(version)) error = toErrorMessage(reason);
      } finally {
        if (isCurrentSearch(version)) {
          loading = false;
          this.#ctx.paint();
        }
      }
    };

    let notices = opts.notices;
    if (opts.kind === "task-list" || (opts.kind === "search" && opts.layout === "task-list")) {
      const start = flow.taskListLineStart ?? flow.lines.length;
      const outcomes: SelectNotice[] = flow.lines
        .slice(start)
        .filter(
          (line): line is FlowPanelLine & { tone: "success" | "warning" | "error" } =>
            line.tone === "success" || line.tone === "warning" || line.tone === "error",
        )
        .map((line) => ({ tone: line.tone, text: line.text }));
      notices = opts.notices ?? outcomes;
      flow.taskListLineStart = flow.lines.length;
      flow.hideLinesWhileQuestion = true;
    }

    const spinnerFrame = () =>
      this.#ctx.theme.spinner[this.#ctx.host.spinnerIndex % this.#ctx.theme.spinner.length] ?? "";

    const panelState = (): SetupOptionPanelState => {
      const state: SetupOptionPanelState = { ...opts, message: "", options: selectOptions, select };
      if (notices !== undefined && notices.length > 0) state.notices = notices;
      if (error !== undefined) state.error = error;
      if (loading) state.loadingFrame = spinnerFrame();
      if (searchableField) state.caretVisible = this.#ctx.host.caretVisible;
      return state;
    };
    flow.question = (width) => renderSelectQuestion(panelState(), this.#ctx.theme, width);
    if (searchableField) this.#ctx.host.startCaretBlink();
    this.#ctx.paint();

    const question = this.#captureQuestion<SetupSelectResult>(
      (key, settle) => {
        const close = (value: SetupSelectResult): void => {
          searchVersion += 1;
          settle(value);
        };
        if (loading) {
          if (key.type === "ctrl-c") close(undefined);
          else if (key.type === "escape") clearSearch();
          else if (key.type === "ctrl-r") this.#ctx.paint();
          return;
        }

        const base = { key, options: selectOptions, searchAction, select };
        const result = multiple
          ? reduceSetupSelectInput({ ...base, kind: opts.kind, required: opts.required })
          : reduceSetupSelectInput({ ...base, kind: opts.kind });
        switch (result.kind) {
          case "cancel":
            close(undefined);
            return;
          case "repaint":
            this.#ctx.paint();
            return;
          case "update":
            select = result.select;
            error = undefined;
            if (searchableField) this.#ctx.host.showCaret();
            this.#ctx.paint();
            return;
          case "submit": {
            const query = searchActionQuery(result.values[0] ?? "");
            const load = searchAction?.load;
            if (query === undefined || load === undefined) {
              close(result.values);
              return;
            }
            void loadSearch(query, load);
            return;
          }
          case "error":
            error = result.message;
            this.#ctx.paint();
            return;
          case "ignore":
            return;
        }
      },
      searchableField ? () => this.#ctx.host.stopCaretBlink() : undefined,
    );
    return await question.promise;
  }

  #readChoice(
    opts: Parameters<SetupFlowRenderer["readChoice"]>[0],
  ): ReturnType<SetupFlowRenderer["readChoice"]> {
    this.#ctx.ensureStarted();
    const flow = this.#requireFlow();
    flow.status = { text: stripTerminalControls(opts.status), startedAtMs: Date.now() };
    let cursor: number | undefined;
    flow.question = (width) =>
      renderSelectQuestion(
        { kind: "actions", context: opts.context, actions: opts.actions, cursor },
        this.#ctx.theme,
        width,
      );
    this.#ctx.paint();

    const question = this.#captureQuestion<string | undefined>(
      (key, settle) => {
        const intent = setupSelectionIntent(key, { textNavigation: true });
        switch (intent?.kind) {
          case "cancel":
            settle(undefined);
            return;
          case "move":
            cursor = moveActionCursor(cursor, intent.direction, opts.actions.length);
            this.#ctx.paint();
            return;
          case "repaint":
            this.#ctx.paint();
            return;
          case "submit":
            if (cursor !== undefined) settle(opts.actions[cursor]!.value);
            return;
          case undefined:
            return;
        }
      },
      () => {
        flow.status = undefined;
      },
    );
    return { choice: question.promise, close: () => question.settle(undefined) };
  }

  async #readEditableSelect(
    opts: Parameters<SetupFlowRenderer["readEditableSelect"]>[0],
  ): Promise<SetupEditableSelectResult | undefined> {
    const flow = this.#beginQuestion(opts.message);
    const initial: Parameters<typeof initialSelectState>[0] = { options: opts.options };
    if (opts.initialValue !== undefined) initial.defaultValue = opts.initialValue;
    let select = initialSelectState(initial);
    let editor = lineOf("");
    let error: string | undefined;

    flow.question = (width) => {
      const state: SetupSelectPanelState = {
        kind: "inline-edit",
        layout: "task-list",
        message: "",
        options: opts.options,
        select,
        edit: {
          optionValue: opts.editable.value,
          caretVisible: this.#ctx.host.caretVisible,
          editor: {
            kind: "rename",
            editor,
            defaultValue: opts.editable.defaultValue,
            formatHint: opts.editable.formatHint,
          },
        },
      };
      if (error !== undefined) state.error = error;
      return renderSelectQuestion(state, this.#ctx.theme, width);
    };
    const onEditableRow = () =>
      selectValueAtCursor([...opts.options], select.cursor) === opts.editable.value;
    const syncEditableRow = () => {
      if (onEditableRow()) {
        this.#ctx.host.startCaretBlink();
      } else {
        editor = lineOf("");
        this.#ctx.host.stopCaretBlink();
      }
    };
    syncEditableRow();
    this.#ctx.paint();

    const question = this.#captureQuestion<SetupEditableSelectResult | undefined>(
      (key, settle) => {
        const intent = setupSelectionIntent(key, { textNavigation: !onEditableRow() });
        switch (intent?.kind) {
          case "cancel":
            settle(undefined);
            return;
          case "move":
            select = reduceSelect(select, { type: intent.direction }, { options: opts.options });
            error = undefined;
            syncEditableRow();
            this.#ctx.paint();
            return;
          case "submit": {
            const value = selectValueAtCursor([...opts.options], select.cursor);
            if (value === undefined) return;
            if (value !== opts.editable.value) {
              settle({ kind: "selected", value });
              return;
            }
            const text = (editor.text || opts.editable.defaultValue).trim();
            const invalid = opts.editable.validate?.(text);
            if (invalid !== undefined) {
              error = invalid;
              this.#ctx.paint();
              return;
            }
            settle(
              text === opts.editable.defaultValue
                ? { kind: "selected", value }
                : { kind: "edited", value, text },
            );
            return;
          }
          case "repaint":
            this.#ctx.paint();
            return;
          case undefined:
            break;
        }
        if (!onEditableRow()) return;
        const edited = this.#ctx.killRing.apply(editor, key);
        if (edited !== undefined) {
          editor = edited;
          error = undefined;
          this.#ctx.host.showCaret();
          this.#ctx.paint();
        }
      },
      () => this.#ctx.host.stopCaretBlink(),
    );
    return await question.promise;
  }

  async #readText(opts: Parameters<SetupFlowRenderer["readText"]>[0]): Promise<string | undefined> {
    if (opts.mask === true) this.#ctx.killRing.clear();
    const flow = this.#beginQuestion(opts.message);
    let editor: LineState = lineOf("");
    let error: string | undefined;

    flow.question = (width) => {
      const state: Parameters<typeof renderTextQuestion>[0] = {
        message: "",
        editor,
        mask: opts.mask === true,
      };
      if (opts.placeholder !== undefined) state.placeholder = opts.placeholder;
      else if (opts.defaultValue !== undefined) state.placeholder = opts.defaultValue;
      if (opts.notices !== undefined) state.notices = opts.notices;
      if (error !== undefined) state.error = error;
      return renderTextQuestion(state, this.#ctx.theme, width, this.#ctx.host.caretVisible);
    };
    this.#ctx.host.startCaretBlink();
    this.#ctx.paint();

    const question = this.#captureQuestion<string | undefined>(
      (key, settle) => {
        const edited = opts.mask
          ? applyLineEditorKey(editor, key)
          : this.#ctx.killRing.apply(editor, key);
        if (edited !== undefined) {
          editor = edited;
          error = undefined;
          this.#ctx.host.showCaret();
          this.#ctx.paint();
          return;
        }
        switch (key.type) {
          case "ctrl-c":
          case "escape":
            settle(undefined);
            return;
          case "ctrl-r":
            this.#ctx.paint();
            return;
          case "enter": {
            const value = editor.text.length > 0 ? editor.text : (opts.defaultValue ?? "");
            const invalid = opts.validate?.(value);
            if (invalid !== undefined) {
              error = invalid;
              this.#ctx.paint();
              return;
            }
            settle(value);
            return;
          }
          default:
            return;
        }
      },
      () => this.#ctx.host.stopCaretBlink(),
    );
    return await question.promise;
  }

  async #readAcknowledge(opts: { message: string; lines: readonly string[] }): Promise<void> {
    const flow = this.#beginQuestion(opts.message);
    flow.question = (width) =>
      renderAcknowledgeQuestion({ message: "", lines: opts.lines }, this.#ctx.theme, width);
    this.#ctx.paint();

    const question = this.#captureQuestion<void>((key, settle) => {
      switch (key.type) {
        case "enter":
        case "escape":
        case "ctrl-c":
          settle();
          return;
        case "ctrl-r":
          this.#ctx.paint();
          return;
        default:
          return;
      }
    });
    return await question.promise;
  }

  #setStatus(status: string | undefined): void {
    const content: SetupFlowStatusState | undefined =
      status === undefined
        ? undefined
        : { text: stripTerminalControls(status), startedAtMs: Date.now() };
    if (this.#flow !== undefined) {
      this.#flow.status = content;
      if (content === undefined) this.#flow.preview = undefined;
      this.#ctx.paint();
      return;
    }
    if (this.#ctx.isInputActive() || this.#ctx.isWorking()) return;
    this.#ctx.setFlowlessStatus(content?.text);
  }

  #renderLine(text: string, tone: "info" | "success" | "warning" | "error"): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    const flow = this.#flow;
    if (flow !== undefined) {
      flow.preview = undefined;
      if (tone === "warning" || tone === "error") {
        for (const buffered of flow.outputBuffer) {
          flow.lines.push({ text: buffered, tone: "info", evidence: true });
        }
      }
      flow.outputBuffer = [];
      flow.lines.push({ text: content, tone });
      this.#ctx.paint();
      return;
    }
    this.#ctx.ensureStarted();
    this.#ctx.pushBlock({ kind: "flow", title: tone, body: content, live: false });
    this.#ctx.paint();
  }

  #replaceContent(content?: {
    headline: string;
    facts: readonly { label: string; value: string }[];
  }): void {
    const flow = this.#flow;
    if (flow === undefined) return;
    flow.lines = [];
    flow.outputBuffer = [];
    flow.preview = undefined;
    flow.status = undefined;
    flow.summary =
      content === undefined
        ? undefined
        : {
            headline: stripTerminalControls(content.headline),
            facts: content.facts.map((fact) => ({
              label: stripTerminalControls(fact.label),
              value: stripTerminalControls(fact.value),
            })),
          };
    this.#ctx.paint();
  }

  #renderOutput(text: string): void {
    const content = stripTerminalControls(text);
    if (content.trim().length === 0) return;
    const flow = this.#flow;
    if (flow === undefined) {
      this.#renderLine(content, "info");
      return;
    }
    flow.preview = content;
    flow.outputBuffer.push(content);
    if (flow.outputBuffer.length > FLOW_OUTPUT_BUFFER_CAP) flow.outputBuffer.shift();
    this.#ctx.paint();
  }

  #waitForInterrupt(options?: { interruptible?: boolean }): {
    promise: Promise<SetupFlowInterrupt>;
    dispose(): void;
  } {
    let fire!: (interrupt: SetupFlowInterrupt) => void;
    const promise = new Promise<SetupFlowInterrupt>((resolve) => {
      fire = resolve;
    });
    this.#flowInterrupt = fire;
    this.#armIdleTrap(options?.interruptible ?? true);
    return {
      promise,
      dispose: () => {
        if (this.#flowInterrupt !== fire) return;
        this.#flowInterrupt = undefined;
        this.#disarmIdleTrap();
      },
    };
  }

  #beginQuestion(title: string): SetupFlowState {
    this.#ctx.ensureStarted();
    this.#ctx.setInputActive(false);
    const flow = this.#requireFlow();
    flow.questionTitle = stripTerminalControls(title);
    if (flow.status !== undefined) {
      flow.status = undefined;
      flow.summary = undefined;
      flow.preview = undefined;
    }
    return flow;
  }

  #requireFlow(): SetupFlowState {
    if (this.#flow === undefined) {
      this.#flow = {
        title: "",
        startedAtMs: Date.now(),
        lines: [],
        outputBuffer: [],
        implicit: true,
      };
    }
    return this.#flow;
  }

  #closeQuestion(keyHandle?: KeyConsumerHandle): void {
    if (this.#flow?.implicit === true) {
      this.#flow = undefined;
    } else if (this.#flow !== undefined) {
      this.#flow.question = undefined;
      this.#flow.questionTitle = undefined;
      this.#flow.hideLinesWhileQuestion = false;
    }
    keyHandle?.release();
    if (this.#ctx.hasStartupEditor()) this.#ctx.resumeStartupDraft();
    else if (this.#flow !== undefined) this.#armIdleTrap();
    if (this.#flow === undefined) this.#ctx.paint();
  }

  #captureQuestion<T>(
    consume: (
      key: TerminalKey,
      settle: (value: T) => void,
      reject: (error: unknown) => void,
    ) => void,
    beforeClose?: () => void,
  ): { promise: Promise<T>; settle(value: T): void } {
    let settled = false;
    let resolve!: (value: T) => void;
    let rejectPromise!: (error: unknown) => void;
    let keyHandle: KeyConsumerHandle | undefined;
    const promise = new Promise<T>((resolvePromise, reject) => {
      resolve = resolvePromise;
      rejectPromise = reject;
    });
    const settle = (value: T): void => {
      if (settled) return;
      settled = true;
      beforeClose?.();
      this.#closeQuestion(keyHandle);
      resolve(value);
    };
    const reject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      beforeClose?.();
      this.#closeQuestion(keyHandle);
      rejectPromise(error);
    };
    this.#ctx.host.clearKeyFlush();
    keyHandle = this.#ctx.host.pushKeyConsumer((key) => {
      if (key.type === "ctrl-c") this.#ctx.onRequestExit();
      consume(key, settle, reject);
    });
    return { promise, settle };
  }

  #armIdleTrap(interruptible = true): void {
    if (this.#ctx.hasStartupEditor()) {
      this.#ctx.resumeStartupDraft();
      return;
    }
    if (this.#flowInterrupt === undefined) return;
    this.#disarmIdleTrap();
    const consumer = (key: TerminalKey): void => {
      if (interruptible && (key.type === "ctrl-c" || key.type === "escape")) {
        if (key.type === "ctrl-c") this.#ctx.onRequestExit();
        const fire = this.#flowInterrupt;
        this.#flowInterrupt = undefined;
        this.#disarmIdleTrap();
        fire?.(key.type === "ctrl-c" ? "ctrl-c" : "escape");
        return;
      }
      if (key.type === "ctrl-r") this.#ctx.paint();
    };
    this.#ctx.host.clearKeyFlush();
    this.#flowIdleKeyHandle = this.#ctx.host.pushKeyConsumer(consumer);
  }

  #disarmIdleTrap(): void {
    if (this.#flowIdleKeyHandle === undefined) return;
    this.#flowIdleKeyHandle.release();
    this.#flowIdleKeyHandle = undefined;
  }
}
