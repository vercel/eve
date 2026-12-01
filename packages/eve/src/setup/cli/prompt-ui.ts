import type { Writable } from "node:stream";

import { wrapTextWithPrefix } from "#compiled/@clack/core/index.js";

import {
  renderCursorRow,
  renderOptionRow,
  renderOptionRowContinuation,
  resolveOptionRowState,
  UNICODE_ROW_GLYPHS,
} from "./option-row.js";

export type PromptState = "initial" | "active" | "submit" | "cancel" | "error";

export type PromptValue = string | number | boolean;

export interface PromptColors {
  blue(text: string): string;
  bold(text: string): string;
  cyan(text: string): string;
  dim(text: string): string;
  gray(text: string): string;
  green(text: string): string;
  inverse(text: string): string;
  red(text: string): string;
  strikethrough(text: string): string;
  white(text: string): string;
  yellow(text: string): string;
}

export interface PromptOption<T extends PromptValue> {
  value: T;
  label: string;
  keywords?: readonly string[];
  trailingAction?: boolean;
  hint?: string;
  focusHint?: string;
  description?: string;
  accent?: "warning";
  disabled?: boolean;
  disabledReason?: string;
  disabledReasonTone?: "warning";
  completed?: boolean;
  locked?: boolean;
  lockedReason?: string;
  featured?: boolean;
  checked?: boolean;
}

export const RAIL = "│";
export const CORNER = "└";
const BULLET_OPEN = "△";
const BULLET_FILLED = "▲";
const SEARCHABLE_VIEW_SIZE = 8;

function railColor(state: PromptState, colors: PromptColors): (text: string) => string {
  switch (state) {
    case "initial":
    case "active":
      return colors.white;
    case "submit":
      return colors.green;
    case "cancel":
      return colors.gray;
    case "error":
      return colors.red;
  }
}

export function bulletFor(state: PromptState, colors: PromptColors): string {
  if (state === "initial" || state === "active") return colors.green(BULLET_OPEN);
  return railColor(state, colors)(BULLET_FILLED);
}

export function railFor(state: PromptState, colors: PromptColors): string {
  return railColor(state, colors)(RAIL);
}

export function cornerFor(state: PromptState, colors: PromptColors): string {
  return railColor(state, colors)(CORNER);
}

function leadRail(colors: PromptColors, leadingRail?: "white" | "green"): string {
  return leadingRail === "green" ? colors.green(RAIL) : colors.white(RAIL);
}

export function formatPromptHeader(
  state: PromptState,
  message: string,
  options: { colors: PromptColors; leadingRail?: "white" | "green" },
): string {
  return `${leadRail(options.colors, options.leadingRail)}\n${bulletFor(state, options.colors)}  ${message}\n`;
}

export function formatPromptSubmission(
  state: PromptState,
  message: string,
  answer: string,
  options: { colors: PromptColors; leadingRail?: "white" | "green" },
): string {
  const tail = answer === "" ? "" : ` ${answer}`;
  return `${leadRail(options.colors, options.leadingRail)}\n${bulletFor(state, options.colors)}  ${options.colors.dim(message)}${tail}`;
}

export function formatPromptOpener(title: string, subtitle: string, colors: PromptColors): string {
  const logo = colors.bold(colors.white("▲"));
  return `\n${logo}   ${colors.bold(title)}\n    ${colors.dim(subtitle)}\n${colors.white(RAIL)}\n`;
}

export function formatPromptOutro(message: string, colors: PromptColors): string {
  return `${colors.green(RAIL)}\n${colors.green("●")}  ${message.replace(/\n/g, "\n   ")}\n`;
}

export function formatPromptCancellation(message: string, colors: PromptColors): string {
  return `${colors.red(RAIL)}\n${colors.red("●")}  ${colors.red(message.replace(/\n/g, "\n   "))}\n`;
}

export function formatRailLine(
  text: string,
  colors: PromptColors,
  output: Writable | undefined,
): string {
  if (text === "") return `${colors.green(RAIL)}\n`;
  const prefix = `${colors.green(RAIL)}  `;
  return `${text
    .split("\n")
    .map((line) => (line === "" ? colors.green(RAIL) : wrapTextWithPrefix(output, line, prefix)))
    .join("\n")}\n`;
}

function selectHelpText(text: string | undefined, rail: string, colors: PromptColors): string {
  if (!text) return "";
  return `\n${rail}\n${text
    .split("\n")
    .map((line) => wrapTextWithPrefix(process.stdout, colors.dim(line), `${rail}  `))
    .join("\n")}\n${rail}`;
}

function renderSubmitRow(isCursor: boolean, colors: PromptColors, label = "Submit"): string {
  const bold = colors.bold(label);
  const content = isCursor
    ? `${UNICODE_ROW_GLYPHS.selectedPointer} ${bold}`
    : `  ${colors.dim(bold)}`;
  return `${renderCursorRow(content, isCursor, colors)} ${colors.green(UNICODE_ROW_GLYPHS.success)}`;
}

function renderListRows<T extends PromptValue>(input: {
  colors: PromptColors;
  options: readonly PromptOption<T>[];
  cursor: number;
  offset?: number;
  selectedSet: ReadonlySet<T>;
  multiple: boolean;
  placeholder: boolean;
  rail: string;
}): string {
  const width = input.options.reduce((w, o) => Math.max(w, o.label.length), 0);
  const offset = input.offset ?? 0;
  return input.options
    .map((option, index) => {
      const isCursor = index + offset === input.cursor;
      const row = renderOptionRow({
        colors: input.colors,
        glyphs: UNICODE_ROW_GLYPHS,
        label: option.label,
        hint: option.hint,
        focusHint: option.focusHint,
        accent: option.accent,
        isCursor,
        state: resolveOptionRowState(option, input.multiple && input.selectedSet.has(option.value)),
        placeholder: input.placeholder,
        hintPadding: width - option.label.length,
      });
      const desc =
        isCursor && option.description && !option.disabled
          ? `\n${input.rail}  ${renderOptionRowContinuation(input.colors.dim(option.description))}`
          : "";
      return `${row}${desc}`;
    })
    .join(`\n${input.rail}  `);
}

function wrapBody(input: {
  state: PromptState;
  head: string;
  body: string;
  colors: PromptColors;
  error?: string;
  footerNote?: string;
}): string {
  const corner = cornerFor(input.state, input.colors);
  if (input.state === "error") {
    return `${input.head.trim()}\n${input.body}\n${corner}  ${input.colors.red(input.error ?? "")}\n`;
  }
  const footer = input.footerNote ? `${corner}  ${input.footerNote}` : corner;
  return `${input.head}${input.body}\n${footer}\n`;
}

export function renderSelectPrompt<T extends PromptValue>(input: {
  colors: PromptColors;
  cursor: number;
  footerNote?: string;
  leadingRail?: "white" | "green";
  message: string;
  helpText?: string;
  options: readonly PromptOption<T>[];
  state: PromptState;
}): string {
  const { colors } = input;
  const rail = railFor(input.state, colors);
  const head = formatPromptHeader(input.state, input.message, {
    colors,
    leadingRail: input.leadingRail,
  });
  const row = input.options[input.cursor];
  if (input.state === "submit") {
    return formatPromptSubmission(input.state, input.message, row?.label ?? "", {
      colors,
      leadingRail: input.leadingRail,
    });
  }
  if (input.state === "cancel") {
    return `${head}${rail}  ${row ? colors.strikethrough(colors.dim(row.label)) : ""}\n${rail}`;
  }
  const rows = renderListRows({
    colors,
    options: input.options,
    cursor: input.cursor,
    selectedSet: new Set<T>(),
    multiple: false,
    placeholder: false,
    rail,
  });
  const body = `${rail}  ${rows}${selectHelpText(input.helpText, rail, colors)}`;
  const corner = cornerFor(input.state, colors);
  return `${head}${body}\n${input.footerNote ? `${corner}  ${input.footerNote}` : corner}\n`;
}

export function renderMultiselectPrompt<T extends PromptValue>(input: {
  colors: PromptColors;
  cursor: number;
  error?: string;
  footerNote?: string;
  leadingRail?: "white" | "green";
  message: string;
  helpText?: string;
  options: readonly PromptOption<T>[];
  selectedValues: readonly T[];
  state: PromptState;
  submitLabel?: string;
}): string {
  const { colors } = input;
  const rail = railFor(input.state, colors);
  const head = formatPromptHeader(input.state, input.message, {
    colors,
    leadingRail: input.leadingRail,
  });
  const selectedSet = new Set(input.selectedValues);
  if (input.state === "submit") {
    const answer =
      selectedSet.size === 0
        ? colors.dim("(none selected)")
        : input.options
            .filter((o) => selectedSet.has(o.value))
            .map((o) => o.label)
            .join(", ");
    return formatPromptSubmission(input.state, input.message, answer, {
      colors,
      leadingRail: input.leadingRail,
    });
  }
  if (input.state === "cancel") {
    return `${head}${rail}  ${colors.strikethrough(colors.dim("cancelled"))}\n${rail}`;
  }
  const rows = renderListRows({
    colors,
    options: input.options,
    cursor: input.cursor,
    selectedSet,
    multiple: true,
    placeholder: true,
    rail,
  });
  const submit = renderSubmitRow(input.cursor === input.options.length, colors, input.submitLabel);
  const emptyNotice = input.options.some((o) => !o.disabled)
    ? ""
    : `\n${rail}\n${rail}  ${colors.dim("(no channels available to add)")}`;
  const body = `${rail}  ${rows}\n${rail}\n${rail}  ${submit}${emptyNotice}${selectHelpText(input.helpText, rail, colors)}`;
  return wrapBody({
    state: input.state,
    head,
    body,
    colors,
    error: input.error,
    footerNote: input.footerNote,
  });
}

export function renderSearchableSelect<T extends PromptValue>(input: {
  colors: PromptColors;
  state: PromptState;
  leadingRail?: "white" | "green";
  message: string;
  multiple: boolean;
  helpText?: string;
  filter: string;
  placeholder?: string;
  options: readonly PromptOption<T>[];
  cursor: number;
  selectedValues: readonly T[];
  submitDisplay: string;
  footerNote?: string;
  error?: string;
  viewSize?: number;
  submitLabel?: string;
}): string {
  const { colors } = input;
  const rail = railFor(input.state, colors);
  const head = formatPromptHeader(input.state, input.message, {
    colors,
    leadingRail: input.leadingRail,
  });
  if (input.state === "submit") {
    return formatPromptSubmission(input.state, input.message, input.submitDisplay, {
      colors,
      leadingRail: input.leadingRail,
    });
  }
  if (input.state === "cancel") {
    return `${head}${rail}  ${colors.strikethrough(colors.dim(input.filter))}${
      input.filter.trim() ? `\n${rail}` : ""
    }`;
  }

  let featuredLead = 0;
  while (input.options[featuredLead]?.featured) featuredLead += 1;
  const baseView = input.viewSize ?? SEARCHABLE_VIEW_SIZE;
  const viewSize =
    input.filter === "" && featuredLead > 0 ? Math.min(featuredLead, baseView) : baseView;
  const onSubmitRow = input.multiple && input.cursor >= input.options.length;
  const cursor = !onSubmitRow && input.cursor >= input.options.length ? 0 : input.cursor;
  const filterInput =
    input.filter.length > 0
      ? input.filter + colors.inverse(" ")
      : input.placeholder
        ? colors.dim(input.placeholder)
        : colors.inverse(" ");

  const start = Math.max(
    0,
    Math.min(cursor - Math.floor(viewSize / 2), Math.max(0, input.options.length - viewSize)),
  );
  const end = Math.min(start + viewSize, input.options.length);
  const window = input.options.slice(start, end);
  const optionLines =
    window.length === 0
      ? colors.dim("(no matches)")
      : renderListRows({
          colors,
          options: window,
          cursor: onSubmitRow ? -1 : cursor,
          offset: start,
          selectedSet: new Set(input.selectedValues),
          multiple: input.multiple,
          placeholder: false,
          rail,
        });

  const submitLine = input.multiple
    ? `\n${rail}\n${rail}  ${renderSubmitRow(onSubmitRow, colors, input.submitLabel)}`
    : "";
  const moreFooter =
    input.options.length > window.length
      ? `\n${rail}  ${colors.dim(`↑↓ ${input.options.length} options, showing ${start + 1}–${end}`)}`
      : "";
  const helpParts = input.multiple
    ? [[colors.cyan("type"), "to filter"]]
    : [
        [colors.cyan("type"), "to filter"],
        [colors.cyan("enter"), "to select"],
      ];
  const help = `\n${rail}  ${colors.dim("(")}${helpParts
    .map(([k, l]) => `${k}${colors.dim(` ${l}`)}`)
    .join(colors.dim(" · "))}${colors.dim(")")}`;
  const body = `${rail}  ${colors.dim(" ")} ${filterInput}\n${rail}  ${optionLines}${submitLine}${moreFooter}${selectHelpText(input.helpText, rail, colors)}${help}`;
  return wrapBody({
    state: input.state,
    head,
    body,
    colors,
    error: input.error,
    footerNote: input.footerNote,
  });
}
