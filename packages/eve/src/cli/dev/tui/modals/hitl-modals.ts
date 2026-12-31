import { stripAnsi, stripTerminalControls, wrapVisibleLine } from "#shared/terminal-text.js";

import type { Block } from "../transcript/block-types.js";
import {
  moveTypeaheadSelection,
  renderCommandSuggestions,
  selectedTypeaheadCommand,
  typeaheadCompletion,
  typeaheadFor,
} from "../composer/command-typeahead.js";
import type {
  AgentTUIInputContext,
  AgentTUIInputOption,
  AgentTUIInputQuestion,
  AgentTUIInputQuestionResponse,
  AgentTUIToolApprovalRequest,
  AgentTUIToolApprovalResponse,
} from "../contracts.js";
import { interruptedError } from "../session/errors.js";
import { renderTransientDrawer } from "./flow-drawer.js";
import { promptInputRows } from "../session/footer.js";
import {
  EMPTY_LINE,
  movePromptLine,
  promptInputBudget,
  type KillRing,
  type LineState,
} from "../terminal/line-editor.js";
import type { PromptCommandSpec } from "../composer/prompt-commands.js";
import { fitQuestionPanel, renderQuestionPanel, renderQuestionPrompt } from "./question-panel.js";
import { setupSelectionIntent } from "../setup/setup-selection-input.js";
import type { KeyConsumerHandle, TerminalHost } from "../terminal/terminal-host.js";
import type { Theme } from "../terminal/theme.js";

const HITL_DRAWER_CHROME_ROWS = 5;

export interface ModalContext {
  readonly host: TerminalHost;
  readonly theme: Theme;
  readonly killRing: KillRing;
  readonly paint: () => void;
  readonly stop: () => void;
  readonly setInputActive: (active: boolean) => void;
  readonly syncInput: (state: LineState) => void;
  readonly setHitlDrawer: (
    drawer: ((width: number) => ReturnType<typeof renderTransientDrawer>) | undefined,
  ) => void;
  readonly setTransientPanel: (
    panel: ((width: number) => ReturnType<typeof renderTransientDrawer>) | undefined,
    onClose?: () => void,
  ) => void;
  readonly closeTransientPanel: () => void;
  readonly setRejectActiveReader: (reject: ((error: Error) => void) | undefined) => void;
  readonly upsertBlock: (block: Block) => void;
  readonly removeBlock: (id: string) => void;
  readonly inputContextLabel: (context: AgentTUIInputContext | undefined) => string | undefined;
}

export async function runToolApprovalModal(
  ctx: ModalContext,
  request: AgentTUIToolApprovalRequest,
): Promise<AgentTUIToolApprovalResponse> {
  ctx.setInputActive(false);
  let approvalCursor = 0;
  ctx.setHitlDrawer((width) =>
    renderTransientDrawer(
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
          maxRows: ctx.host.height() - HITL_DRAWER_CHROME_ROWS,
        },
        ctx.theme,
        width,
      ),
      ["y yes · n no · Ctrl-C cancel"],
      ctx.theme,
      width,
      ctx.inputContextLabel(request.context),
      false,
      "left",
    ),
  );
  ctx.paint();

  return await new Promise((resolve, reject) => {
    let keyHandle: KeyConsumerHandle | undefined;
    const settle = (response: AgentTUIToolApprovalResponse) => {
      ctx.setHitlDrawer(undefined);
      keyHandle?.release();
      keyHandle = undefined;
      ctx.paint();
      resolve(response);
    };
    ctx.setRejectActiveReader((error) => {
      keyHandle?.release();
      keyHandle = undefined;
      reject(error);
    });
    keyHandle = ctx.host.pushKeyConsumer((key) => {
      switch (key.type) {
        case "text": {
          if (key.framing !== "unframed") break;
          const value = key.value.toLowerCase();
          if (value === "y") settle({ approved: true });
          else if (value === "n") settle({ approved: false, reason: "Denied by user." });
          break;
        }
        case "up":
        case "ctrl-p":
          approvalCursor = 0;
          ctx.paint();
          break;
        case "down":
        case "ctrl-n":
          approvalCursor = 1;
          ctx.paint();
          break;
        case "enter":
          settle(
            approvalCursor === 0
              ? { approved: true }
              : { approved: false, reason: "Denied by user." },
          );
          break;
        case "ctrl-r":
          ctx.paint();
          break;
        case "ctrl-c":
          keyHandle?.release();
          keyHandle = undefined;
          ctx.setHitlDrawer(undefined);
          ctx.stop();
          reject(interruptedError());
          break;
        default:
          break;
      }
    });
  });
}

export async function runInputQuestionModal(
  ctx: ModalContext,
  question: AgentTUIInputQuestion,
): Promise<AgentTUIInputQuestionResponse | undefined> {
  ctx.setInputActive(false);

  const optionList = question.options ?? [];
  const hasOptions = optionList.length > 0;
  const allowFreeform = question.allowFreeform === true || !hasOptions;
  const hasFreeformRow = allowFreeform && hasOptions;
  const totalRows = optionList.length + (hasFreeformRow ? 1 : 0);
  const sectionKey = `question:${question.requestId}`;

  let mode: "select" | "text" = hasOptions ? "select" : "text";
  let cursorIndex = Math.max(
    0,
    optionList.findIndex((option) => option.id === question.initialOptionId),
  );
  let editor = EMPTY_LINE;

  const isOnFreeformRow = () => hasFreeformRow && cursorIndex === optionList.length;

  const selectDrawer = (width: number) =>
    renderTransientDrawer(
      [
        ...renderQuestionPanel(
          {
            prompt: stripTerminalControls(question.prompt),
            options: optionList,
            cursor: cursorIndex,
            allowFreeform: hasFreeformRow,
            editor,
            caretVisible: ctx.host.caretVisible,
            maxRows: ctx.host.height() - HITL_DRAWER_CHROME_ROWS,
          },
          ctx.theme,
          width,
        ),
      ],
      ["↑/↓ move · enter to select · esc to dismiss"],
      ctx.theme,
      width,
      ctx.inputContextLabel(question.context),
      false,
      "left",
    );

  const textPanel = (width: number) => {
    const inputRows = promptInputRows({
      text: editor.text,
      cursor: editor.cursor,
      width: Math.max(1, width - 2),
      theme: ctx.theme,
      caretVisible: ctx.host.caretVisible,
      ghost: "",
      maxRows: 3,
    });
    if (inputRows.at(-1) === "") inputRows.pop();
    return renderTransientDrawer(
      fitQuestionPanel(
        [
          ...renderQuestionPrompt(question.prompt, ctx.theme, width),
          "",
          ...inputRows.map((row) => `  ${row}`),
        ],
        ctx.host.height() - HITL_DRAWER_CHROME_ROWS,
      ),
      ["Enter submit · Esc dismiss"],
      ctx.theme,
      width,
      ctx.inputContextLabel(question.context),
      false,
      "left",
    );
  };

  const syncFreeformCaret = () => {
    if (isOnFreeformRow()) {
      ctx.host.startCaretBlink();
    } else {
      ctx.host.stopCaretBlink();
      ctx.host.showCaret();
    }
  };

  if (mode === "select") {
    ctx.setInputActive(false);
    ctx.removeBlock(sectionKey);
    ctx.setHitlDrawer(selectDrawer);
    syncFreeformCaret();
  } else {
    ctx.setHitlDrawer(textPanel);
    ctx.setInputActive(true);
    ctx.syncInput(editor);
    ctx.host.startCaretBlink();
  }
  ctx.paint();

  let questionKeyHandle: KeyConsumerHandle | undefined;
  const closeWithBlock = (body: string) => {
    ctx.setHitlDrawer(undefined);
    ctx.upsertBlock({
      id: sectionKey,
      kind: "question",
      title: stripTerminalControls(question.prompt),
      body: `${ctx.theme.colors.dim(ctx.theme.glyph.elbow)}  ${body}`,
      preformatted: true,
      live: false,
    });
    ctx.setInputActive(false);
    ctx.host.stopCaretBlink();
    questionKeyHandle?.release();
    questionKeyHandle = undefined;
    ctx.paint();
  };

  const finalize = (resolved: {
    optionId?: string;
    text?: string;
    label: string;
  }): AgentTUIInputQuestionResponse => {
    closeWithBlock(stripTerminalControls(resolved.label));
    const response: AgentTUIInputQuestionResponse = {};
    if (resolved.optionId !== undefined) response.optionId = resolved.optionId;
    if (resolved.text !== undefined) response.text = resolved.text;
    return response;
  };

  const moveCursor = (delta: number) => {
    if (totalRows === 0) return;
    cursorIndex = (cursorIndex + delta + totalRows) % totalRows;
    syncFreeformCaret();
    ctx.paint();
  };

  return await new Promise<AgentTUIInputQuestionResponse | undefined>((resolve, reject) => {
    const dismiss = () => {
      closeWithBlock(ctx.theme.colors.dim("Skipped. The question stays open."));
      resolve(undefined);
    };

    ctx.setRejectActiveReader((error) => {
      questionKeyHandle?.release();
      questionKeyHandle = undefined;
      reject(error);
    });
    questionKeyHandle = ctx.host.pushKeyConsumer((key) => {
      if (key.type === "ctrl-c") {
        const editing = mode === "text" || isOnFreeformRow();
        if (editing && editor.text.length > 0) {
          editor = EMPTY_LINE;
          ctx.host.showCaret();
          if (mode === "text") ctx.syncInput(editor);
          ctx.paint();
          return;
        }
        questionKeyHandle?.release();
        questionKeyHandle = undefined;
        ctx.setHitlDrawer(undefined);
        ctx.host.stopCaretBlink();
        ctx.stop();
        reject(interruptedError());
        return;
      }

      if (key.type === "ctrl-r") {
        ctx.paint();
        return;
      }

      if (mode === "select") {
        const textNavigation = setupSelectionIntent(key, {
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
              if (resolvedText !== undefined) resolve(finalize(resolvedText));
              break;
            }
            const option = optionList[cursorIndex];
            if (option) resolve(finalize({ optionId: option.id, label: option.label }));
            break;
          }
          case "escape":
            if (isOnFreeformRow() && editor.text.length > 0) {
              editor = EMPTY_LINE;
              ctx.host.showCaret();
              ctx.paint();
              break;
            }
            dismiss();
            break;
          default: {
            if (isOnFreeformRow()) {
              const edited = ctx.killRing.apply(editor, key);
              if (edited !== undefined) {
                editor = edited;
                ctx.host.showCaret();
                ctx.paint();
              }
            }
            break;
          }
        }
        return;
      }

      const edited = ctx.killRing.apply(editor, key, { multiline: true });
      if (edited !== undefined) {
        editor = edited;
        ctx.host.showCaret();
        ctx.syncInput(editor);
        ctx.paint();
        return;
      }

      switch (key.type) {
        case "up":
        case "down": {
          const moved = movePromptLine(
            editor,
            key.type,
            promptInputBudget(Math.max(1, ctx.host.width() - 2)),
          );
          if (moved !== undefined) {
            editor = moved;
            ctx.host.showCaret();
            ctx.syncInput(editor);
            ctx.paint();
          }
          break;
        }
        case "enter": {
          const resolvedText = resolveQuestionText(editor.text, question);
          if (resolvedText !== undefined) resolve(finalize(resolvedText));
          break;
        }
        case "escape":
          if (editor.text.length > 0) {
            editor = EMPTY_LINE;
            ctx.host.showCaret();
            ctx.syncInput(editor);
            ctx.paint();
            break;
          }
          dismiss();
          break;
        default:
          break;
      }
    });
  });
}

export async function runCommandPickerModal(
  ctx: ModalContext,
  commands: readonly PromptCommandSpec[],
): Promise<string | undefined> {
  ctx.setInputActive(false);
  let state = typeaheadFor(commands, "/");
  const drawer = (width: number) => {
    const rows = renderCommandSuggestions(state, ctx.theme, width);
    const visible = Math.max(1, ctx.host.height() - 7);
    const start = Math.max(0, Math.min(state.selectedIndex - visible + 1, rows.length - visible));
    return renderTransientDrawer(
      rows.slice(start, start + visible),
      ["↑/↓ move · Enter select · Esc close"],
      ctx.theme,
      width,
    );
  };

  return await new Promise((resolve) => {
    let keyHandle: KeyConsumerHandle | undefined;
    const close = (value: string | undefined) => {
      keyHandle?.release();
      keyHandle = undefined;
      ctx.closeTransientPanel();
      resolve(value);
    };
    ctx.setTransientPanel(drawer, () => {
      keyHandle?.release();
      keyHandle = undefined;
      resolve(undefined);
    });
    ctx.paint();
    keyHandle = ctx.host.pushKeyConsumer((key) => {
      if (key.type === "up" || key.type === "ctrl-p") {
        state = moveTypeaheadSelection(state, -1);
        ctx.paint();
      } else if (key.type === "down" || key.type === "ctrl-n") {
        state = moveTypeaheadSelection(state, 1);
        ctx.paint();
      } else if (key.type === "enter") {
        const command = selectedTypeaheadCommand(state);
        close(command === undefined ? undefined : typeaheadCompletion(command));
      } else if (key.type === "escape" || key.type === "ctrl-c") {
        close(undefined);
      }
    });
  });
}

export async function runInfoPanelModal(ctx: ModalContext, text: string): Promise<void> {
  ctx.setInputActive(false);
  const plainText = stripAnsi(text);
  let scroll = 0;
  const infoRows = (width: number) =>
    plainText
      .split("\n")
      .flatMap((line) => wrapVisibleLine(line, Math.max(1, width - 4)).map((part) => `  ${part}`));
  const drawer = (width: number) => {
    const rows = infoRows(width);
    const visible = Math.max(1, ctx.host.height() - 7);
    scroll = Math.min(scroll, Math.max(0, rows.length - visible));
    return renderTransientDrawer(
      rows.slice(scroll, scroll + visible),
      [rows.length > visible ? "↑/↓ scroll · Esc close" : "Esc to close"],
      ctx.theme,
      width,
    );
  };
  await new Promise<void>((resolve) => {
    let keyHandle: KeyConsumerHandle | undefined;
    const close = () => {
      keyHandle?.release();
      keyHandle = undefined;
      ctx.closeTransientPanel();
      resolve();
    };
    ctx.setTransientPanel(drawer, () => {
      keyHandle?.release();
      keyHandle = undefined;
      resolve();
    });
    ctx.paint();
    keyHandle = ctx.host.pushKeyConsumer((key) => {
      if (key.type === "up" || key.type === "ctrl-p") {
        scroll = Math.max(0, scroll - 1);
        ctx.paint();
      } else if (key.type === "down" || key.type === "ctrl-n") {
        const visible = Math.max(1, ctx.host.height() - 7);
        scroll = Math.min(scroll + 1, Math.max(0, infoRows(ctx.host.width()).length - visible));
        ctx.paint();
      } else if (key.type === "escape" || key.type === "ctrl-c" || key.type === "enter") {
        close();
      }
    });
  });
}

function resolveQuestionText(
  rawText: string,
  question: AgentTUIInputQuestion,
): { optionId?: string; text?: string; label: string } | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return undefined;

  const normalized = trimmed.toLowerCase();
  const options = question.options ?? [];

  if (options.length > 0) {
    const matched = matchQuestionOption(normalized, options);
    if (matched !== undefined) return { optionId: matched.id, label: matched.label };
  }

  const acceptsFreeform = question.allowFreeform === true || options.length === 0;
  if (acceptsFreeform) return { text: trimmed, label: trimmed };
  return undefined;
}

function matchQuestionOption(
  normalized: string,
  options: ReadonlyArray<AgentTUIInputOption>,
): AgentTUIInputOption | undefined {
  const byId = options.find((option) => option.id.toLowerCase() === normalized);
  if (byId !== undefined) return byId;
  const byLabel = options.find((option) => option.label.toLowerCase() === normalized);
  if (byLabel !== undefined) return byLabel;
  const numericIndex = Number(normalized);
  if (Number.isInteger(numericIndex) && numericIndex > 0 && numericIndex <= options.length) {
    return options[numericIndex - 1];
  }
  return undefined;
}
