import type {
  AgentTUIInputContext,
  AgentTUIInputOption,
  AgentTUIInputQuestion,
} from "../contracts.js";
import { visibleLine, type LineState } from "../terminal/line-editor.js";
import type { Theme } from "../terminal/theme.js";
import {
  clipVisible,
  renderInputText,
  renderInputWithBlockCursor,
  stripTerminalControls,
  wrapVisibleLine,
} from "#shared/terminal-text.js";
import { renderOptionRow } from "#setup/cli/option-row.js";

const FREEFORM_ROW_LABEL = "Type your own answer…";

interface QuestionPanelState {
  readonly prompt: string;
  readonly options: readonly AgentTUIInputOption[];
  readonly cursor: number;
  readonly allowFreeform: boolean;
  readonly editor: LineState;
  readonly caretVisible: boolean;
  readonly maxRows?: number;
}

export function renderQuestionPanel(
  state: QuestionPanelState,
  theme: Theme,
  width: number,
): string[] {
  const rows = renderQuestionPrompt(state.prompt, theme, width);
  rows.push("");
  let focusedRow = rows.length;
  let focusedEndRow = focusedRow;
  for (const [index, option] of state.options.entries()) {
    if (index === state.cursor) focusedRow = rows.length;
    rows.push(
      ...renderQuestionChoice(option, index === state.cursor, theme).flatMap((row) =>
        row.split(/\r?\n/u),
      ),
    );
    if (index === state.cursor) focusedEndRow = rows.length - 1;
  }
  if (state.allowFreeform) {
    if (state.cursor === state.options.length) focusedRow = focusedEndRow = rows.length;
    rows.push(renderFreeformRow(state, theme, width));
  }

  return fitQuestionPanel(
    rows.map((row) => clipVisible(row, width)),
    state.maxRows ?? rows.length,
    focusedRow,
    focusedEndRow,
  );
}

export function renderQuestionPrompt(prompt: string, theme: Theme, width: number): string[] {
  return stripTerminalControls(prompt)
    .split(/\r?\n/u)
    .flatMap((line) => wrapVisibleLine(line, Math.max(1, width - 2)))
    .map((line) => `  ${theme.colors.bold(line)}`);
}

export function fitQuestionPanel(
  rows: readonly string[],
  maxRows: number,
  focusedRow = rows.length - 1,
  focusedEndRow = focusedRow,
): string[] {
  const end = Math.min(focusedEndRow, focusedRow + maxRows - 1);
  const start = Math.max(0, Math.min(end - maxRows + 1, rows.length - maxRows));
  return rows.slice(start, start + maxRows);
}

export function inputContextLabel(
  context: AgentTUIInputContext | undefined,
  theme: Theme,
): string | undefined {
  const parts: string[] = [];
  if (context?.requester !== undefined) parts.push(stripTerminalControls(context.requester));
  if (context?.position !== undefined) {
    parts.push(`${context.position.index} of ${context.position.total}`);
  }
  return parts.length === 0 ? undefined : parts.join(` ${theme.glyph.dot} `);
}

function renderQuestionChoice(
  option: AgentTUIInputOption,
  isCursor: boolean,
  theme: Theme,
): string[] {
  const row = renderOptionRow({
    colors: theme.colors,
    glyphs: {
      pointer: theme.glyph.pointer,
      selectedPointer: theme.glyph.selectedPointer,
      success: theme.glyph.success,
      placeholder: theme.glyph.option,
      dot: theme.glyph.dot,
      warning: theme.glyph.warning,
    },
    label: option.label,
    isCursor,
    state: { kind: "available", checked: false },
    placeholder: false,
    presentation: "minimal",
  });
  const rows = [`  ${row}`];
  if (option.description !== undefined && option.description.length > 0) {
    rows.push(`     ${theme.colors.dim(option.description)}`);
  }
  return rows;
}

function renderFreeformRow(state: QuestionPanelState, theme: Theme, width: number): string {
  const c = theme.colors;
  const focused = state.cursor === state.options.length;
  const budget = Math.max(4, width - 6);
  if (!focused) {
    const visible = visibleLine(state.editor, budget, theme.glyph.ellipsis);
    const value =
      state.editor.text.length === 0
        ? FREEFORM_ROW_LABEL
        : `${visible.before}${visible.under}${visible.after}`;
    return `     ${c.dim(value)}`;
  }

  const placeholder = state.editor.text.length === 0;
  const line = placeholder ? { text: FREEFORM_ROW_LABEL, cursor: 0 } : state.editor;
  return `     ${renderInputWithBlockCursor({
    ...visibleLine(line, budget, theme.glyph.ellipsis),
    visible: state.caretVisible,
    inverse: c.inverse,
    render: placeholder ? (text) => c.dim(renderInputText(text)) : undefined,
  })}`;
}

export function resolveQuestionText(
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

export function matchQuestionOption(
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
