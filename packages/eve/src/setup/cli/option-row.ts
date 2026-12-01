export interface RowColors {
  blue(text: string): string;
  bold(text: string): string;
  dim(text: string): string;
  green(text: string): string;
  inverse(text: string): string;
  yellow(text: string): string;
}

interface RowGlyphs {
  pointer: string;
  selectedPointer: string;
  success: string;
  placeholder: string;
  dot: string;
  warning: string;
}

export const UNICODE_ROW_GLYPHS: RowGlyphs = {
  pointer: "›",
  selectedPointer: "›",
  success: "✓",
  placeholder: " ",
  dot: "·",
  warning: "⚠",
};

export type OptionRowState =
  | { kind: "available"; checked: boolean }
  | { kind: "completed" }
  | { kind: "disabled"; reason?: string; reasonTone?: "warning" }
  | { kind: "locked"; reason?: string };

interface OptionRowInput {
  colors: RowColors;
  glyphs: RowGlyphs;
  label: string;
  hint?: string;
  focusHint?: string;
  isCursor: boolean;
  state: OptionRowState;
  placeholder: boolean;
  presentation?: "cursor" | "minimal";
  hintPadding?: number;
  accent?: "warning";
}

export function resolveOptionRowState(
  option: {
    disabled?: boolean;
    disabledReason?: string;
    disabledReasonTone?: "warning";
    completed?: boolean;
    locked?: boolean;
    lockedReason?: string;
  },
  checked: boolean,
): OptionRowState {
  if (
    Number(option.disabled === true) +
      Number(option.completed === true) +
      Number(option.locked === true) >
    1
  ) {
    throw new Error("An option row cannot combine disabled, completed, or locked states.");
  }
  if (option.disabled === true) {
    const state: Extract<OptionRowState, { kind: "disabled" }> = { kind: "disabled" };
    if (option.disabledReason !== undefined) state.reason = option.disabledReason;
    if (option.disabledReasonTone !== undefined) state.reasonTone = option.disabledReasonTone;
    return state;
  }
  if (option.completed === true) return { kind: "completed" };
  if (option.locked === true) {
    const state: Extract<OptionRowState, { kind: "locked" }> = { kind: "locked" };
    if (option.lockedReason !== undefined) state.reason = option.lockedReason;
    return state;
  }
  return { kind: "available", checked };
}

export function renderCursorRow(
  text: string,
  selected: boolean,
  colors: Pick<RowColors, "blue" | "inverse" | "yellow" | "bold">,
  accent?: "warning",
): string {
  if (!selected) return ` ${text}`;
  return (accent === "warning" ? colors.yellow : colors.bold)(` ${text}`);
}

export function renderOptionRowContinuation(text: string): string {
  return `   ${text}`;
}

export function renderOptionRow(input: OptionRowInput): string {
  const { colors: c, glyphs, state } = input;
  const unfocused = input.placeholder ? c.dim(glyphs.placeholder) : " ";
  const paren = (r?: string) => (r === undefined ? "" : ` (${r})`);

  let glyph: string;
  let label: string;
  if (state.kind === "available") {
    glyph = input.isCursor
      ? state.checked
        ? glyphs.success
        : glyphs.selectedPointer
      : state.checked
        ? c.green(glyphs.success)
        : unfocused;
    label = !input.isCursor && input.accent === "warning" ? c.yellow(input.label) : input.label;
  } else if (state.kind === "completed") {
    glyph = input.isCursor ? c.dim(glyphs.pointer) : c.green(glyphs.success);
    label = c.dim(input.label);
  } else if (state.kind === "disabled") {
    glyph = input.isCursor ? c.dim(glyphs.pointer) : unfocused;
    label =
      state.reasonTone === "warning"
        ? `${c.dim(input.label)}${c.yellow(state.reason === undefined ? "" : ` ${glyphs.warning} ${state.reason}`)}`
        : c.dim(`${input.label}${paren(state.reason)}`);
  } else {
    glyph = c.dim(c.green(glyphs.success));
    label = c.dim(`${input.label}${paren(state.reason)}`);
  }

  const selected = input.isCursor && state.kind === "available";
  const hintText = input.isCursor && input.focusHint !== undefined ? input.focusHint : input.hint;
  const hint =
    hintText === undefined
      ? ""
      : c.dim(`${" ".repeat(Math.max(0, (input.hintPadding ?? 0) + 1))}${glyphs.dot} ${hintText}`);

  if (input.presentation === "minimal") {
    const styledLabel =
      state.kind === "available" ? (selected ? c.bold(label) : c.dim(label)) : label;
    const marker =
      (state.kind === "available" && !state.checked) ||
      (state.kind === "disabled" && !input.isCursor)
        ? " "
        : glyph;
    return ` ${marker} ${styledLabel}${hint}`;
  }
  return `${renderCursorRow(`${glyph} ${label}`, selected, c, input.accent)}${hint}`;
}
