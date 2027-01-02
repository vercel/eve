import { sanitizeForTerminal } from "#cli/ui/output.js";
import { sliceVisible, visibleLength } from "#shared/terminal-text.js";

import { PROMPT_COMMANDS, type PromptCommandSpec } from "./prompt-commands.js";
import type { Theme } from "../terminal/theme.js";

export interface PromptArgumentSuggestion {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
  readonly next?: readonly PromptArgumentSuggestion[];
}

interface ArgumentTypeaheadQuery {
  readonly command: string;
  readonly argument: string;
  readonly completed: readonly string[];
  readonly argumentStart: number;
}

export interface ArgumentTypeaheadState extends ArgumentTypeaheadQuery {
  readonly suggestions: readonly PromptArgumentSuggestion[];
  readonly selectedIndex: number;
}

function typeaheadCommand(
  command: string,
  commands: readonly PromptCommandSpec[] = PROMPT_COMMANDS,
):
  | {
      readonly name: string;
      readonly maxArguments: number;
      readonly loadingLabel: string;
    }
  | undefined {
  const spec = commands.find((candidate) => candidate.name === command);
  if (spec?.typeahead === undefined) return undefined;
  return { name: spec.name, ...spec.typeahead };
}

export function argumentTypeaheadLoadingLabel(
  command: string,
  commands: readonly PromptCommandSpec[] = PROMPT_COMMANDS,
): string {
  return typeaheadCommand(command, commands)?.loadingLabel ?? "suggestions";
}

export function argumentTypeaheadQuery(
  text: string,
  commands: readonly PromptCommandSpec[] = PROMPT_COMMANDS,
): ArgumentTypeaheadQuery | undefined {
  if (!text.startsWith("/")) return undefined;
  const commandEnd = text.indexOf(" ");
  if (commandEnd < 0) return undefined;
  const typeahead = typeaheadCommand(text.slice(1, commandEnd), commands);
  if (typeahead === undefined) return undefined;

  const tokens: { value: string; start: number }[] = [];
  let cursor = commandEnd;
  while (cursor < text.length) {
    while (text[cursor] === " ") cursor += 1;
    if (cursor === text.length) break;
    const start = cursor;
    while (cursor < text.length && text[cursor] !== " ") cursor += 1;
    tokens.push({ value: text.slice(start, cursor), start });
  }
  const argumentCount = tokens.length + (text.endsWith(" ") ? 1 : 0);
  if (text.slice(commandEnd).includes("\n") || argumentCount > typeahead.maxArguments) {
    return undefined;
  }
  const active = tokens.at(-1);
  const completed = tokens.map((token) => token.value);
  if (!text.endsWith(" ") && active !== undefined) completed.pop();
  return {
    command: typeahead.name,
    argument: text.endsWith(" ") ? "" : (active?.value ?? ""),
    completed,
    argumentStart: text.endsWith(" ") ? text.length : (active?.start ?? text.length),
  };
}

function sanitizeSuggestion(suggestion: PromptArgumentSuggestion): PromptArgumentSuggestion {
  const sanitized: {
    value: string;
    label: string;
    hint?: string;
    next?: readonly PromptArgumentSuggestion[];
  } = {
    value: sanitizeForTerminal(suggestion.value),
    label: sanitizeForTerminal(suggestion.label),
  };
  if (suggestion.hint !== undefined) sanitized.hint = sanitizeForTerminal(suggestion.hint);
  if (suggestion.next !== undefined) sanitized.next = suggestion.next.map(sanitizeSuggestion);
  return sanitized;
}

export function argumentTypeaheadFor(
  query: ArgumentTypeaheadQuery,
  catalog: readonly PromptArgumentSuggestion[],
  previous?: ArgumentTypeaheadState,
): ArgumentTypeaheadState {
  const root = catalog.map(sanitizeSuggestion);
  const candidates =
    query.completed.length === 0
      ? root
      : (root.find((suggestion) => suggestion.value === query.completed[0])?.next ?? []);
  const normalized = query.argument.toLowerCase();
  const suggestions = candidates.filter(
    (suggestion) =>
      suggestion.value.toLowerCase().includes(normalized) ||
      suggestion.label.toLowerCase().includes(normalized) ||
      (suggestion.hint?.toLowerCase().includes(normalized) ?? false),
  );
  const selected = previous?.suggestions[previous.selectedIndex];
  const selectedIndex =
    selected === undefined ? -1 : suggestions.findIndex((item) => item.value === selected.value);
  return { ...query, suggestions, selectedIndex: selectedIndex >= 0 ? selectedIndex : 0 };
}

export function moveArgumentTypeaheadSelection(
  state: ArgumentTypeaheadState,
  delta: 1 | -1,
): ArgumentTypeaheadState {
  if (state.suggestions.length === 0) return state;
  return {
    ...state,
    selectedIndex:
      (state.selectedIndex + delta + state.suggestions.length) % state.suggestions.length,
  };
}

export function selectedArgumentSuggestion(
  state: ArgumentTypeaheadState,
): PromptArgumentSuggestion | undefined {
  return state.suggestions[state.selectedIndex];
}

export function argumentTypeaheadCompletion(
  state: ArgumentTypeaheadState,
  suggestion: PromptArgumentSuggestion,
): string {
  return `/${state.command} ${[...state.completed, suggestion.value].join(" ")}`;
}

export function renderArgumentSuggestions(
  state: ArgumentTypeaheadState,
  theme: Theme,
  width: number,
): string[] {
  const c = theme.colors;
  const viewSize = Math.min(8, state.suggestions.length);
  const start = Math.max(
    0,
    Math.min(state.selectedIndex - Math.floor(viewSize / 2), state.suggestions.length - viewSize),
  );
  return state.suggestions.slice(start, start + viewSize).map((suggestion, index) => {
    const value =
      start + index === state.selectedIndex ? c.bold(suggestion.value) : c.dim(suggestion.value);
    const row = `${" ".repeat(state.argumentStart + 2)}${value}`;
    return visibleLength(row) > width ? sliceVisible(row, width) : row;
  });
}
