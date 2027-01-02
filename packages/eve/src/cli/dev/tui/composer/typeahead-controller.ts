import { clipVisible } from "#shared/terminal-text.js";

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
import { parsePromptCommand, type PromptCommandSpec } from "./prompt-commands.js";
import type { Theme } from "../terminal/theme.js";

const ARGUMENT_CATALOG_LOADING_DELAY_MS = 500;

export type ArgumentSuggestionProvider = (
  command: string,
  argument?: string,
) => Promise<readonly PromptArgumentSuggestion[]>;

export class TypeaheadController {
  readonly #commands: readonly PromptCommandSpec[];
  readonly #provider?: ArgumentSuggestionProvider;
  readonly #dynamicCommands: ReadonlySet<string>;
  readonly #onUpdate: () => void;

  #commandState?: CommandTypeaheadState;
  #argumentState?: ArgumentTypeaheadState;
  #dynamicRequestSeq = 0;
  readonly #catalogs = new Map<
    string,
    | { kind: "loading"; visible: boolean }
    | { kind: "ready"; suggestions: readonly PromptArgumentSuggestion[] }
  >();
  readonly #loadingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: {
    readonly commands: readonly PromptCommandSpec[];
    readonly provider?: ArgumentSuggestionProvider;
    readonly dynamicCommands?: ReadonlySet<string>;
    readonly onUpdate: () => void;
  }) {
    this.#commands = options.commands;
    this.#provider = options.provider;
    this.#dynamicCommands = options.dynamicCommands ?? new Set();
    this.#onUpdate = options.onUpdate;
  }

  sync(text: string, isInputActive: () => boolean, currentInputText: () => string): void {
    this.#commandState = typeaheadFor(this.#commands, text, this.#commandState);
    const query = argumentTypeaheadQuery(text, this.#commands);
    if (query === undefined || this.#provider === undefined) {
      this.#argumentState = undefined;
      return;
    }
    if (this.#dynamicCommands.has(query.command)) {
      const requestSeq = ++this.#dynamicRequestSeq;
      void this.#provider(query.command, query.argument)
        .catch(() => [] as readonly PromptArgumentSuggestion[])
        .then((suggestions) => {
          if (requestSeq !== this.#dynamicRequestSeq || !isInputActive()) return;
          const latest = argumentTypeaheadQuery(currentInputText(), this.#commands);
          if (latest === undefined || latest.command !== query.command) return;
          this.#argumentState = argumentTypeaheadFor(latest, suggestions, this.#argumentState);
          this.#onUpdate();
        });
      return;
    }
    const catalog = this.#catalogs.get(query.command);
    if (catalog === undefined) {
      this.#catalogs.set(query.command, { kind: "loading", visible: false });
      const command = query.command;
      this.#loadingTimers.set(
        command,
        setTimeout(() => {
          this.#loadingTimers.delete(command);
          const pending = this.#catalogs.get(command);
          if (pending?.kind !== "loading") return;
          this.#catalogs.set(command, { kind: "loading", visible: true });
          this.#onUpdate();
        }, ARGUMENT_CATALOG_LOADING_DELAY_MS),
      );
      void this.#provider(command)
        .catch(() => [])
        .then((suggestions) => {
          const timer = this.#loadingTimers.get(command);
          if (timer !== undefined) clearTimeout(timer);
          this.#loadingTimers.delete(command);
          this.#catalogs.set(command, { kind: "ready", suggestions });
          if (isInputActive()) this.sync(currentInputText(), isInputActive, currentInputText);
          this.#onUpdate();
        });
      this.#argumentState = undefined;
      return;
    }
    if (catalog.kind === "loading") {
      this.#argumentState = undefined;
      return;
    }
    this.#argumentState = argumentTypeaheadFor(query, catalog.suggestions, this.#argumentState);
  }

  clear(): void {
    this.#commandState = undefined;
    this.#argumentState = undefined;
  }

  dispose(): void {
    for (const timer of this.#loadingTimers.values()) clearTimeout(timer);
    this.#loadingTimers.clear();
  }

  inlineHint(): string | undefined {
    return this.#commandState === undefined ? undefined : inlineCommandHint(this.#commandState);
  }

  drawerRows(text: string, theme: Theme, width: number): string[] {
    const query = argumentTypeaheadQuery(text, this.#commands);
    const catalog = query === undefined ? undefined : this.#catalogs.get(query.command);
    if (catalog?.kind === "loading" && catalog.visible && query !== undefined) {
      return [
        clipVisible(
          theme.colors.dim(
            `Loading ${argumentTypeaheadLoadingLabel(query.command, this.#commands)}…`,
          ),
          width,
        ),
      ];
    }
    if (this.#argumentState !== undefined) {
      return renderArgumentSuggestions(this.#argumentState, theme, width);
    }
    return this.#commandState !== undefined && isTypeaheadOpen(this.#commandState)
      ? renderCommandSuggestions(this.#commandState, theme, width)
      : [];
  }

  move(delta: 1 | -1): boolean {
    if (this.#argumentState !== undefined && this.#argumentState.suggestions.length > 0) {
      this.#argumentState = moveArgumentTypeaheadSelection(this.#argumentState, delta);
      return true;
    }
    if (this.#commandState !== undefined && isTypeaheadOpen(this.#commandState)) {
      this.#commandState = moveTypeaheadSelection(this.#commandState, delta);
      return true;
    }
    return false;
  }

  dismiss(): boolean {
    if (this.#argumentState !== undefined) {
      this.#argumentState = undefined;
      return true;
    }
    if (this.#commandState !== undefined && isTypeaheadOpen(this.#commandState)) {
      this.#commandState = dismissTypeahead(this.#commandState);
      return true;
    }
    return false;
  }

  acceptTab(): string | undefined {
    if (this.#argumentState !== undefined && this.#argumentState.suggestions.length > 0) {
      const selected = selectedArgumentSuggestion(this.#argumentState);
      if (selected !== undefined) return argumentTypeaheadCompletion(this.#argumentState, selected);
    }
    const open =
      this.#commandState !== undefined && isTypeaheadOpen(this.#commandState)
        ? this.#commandState
        : undefined;
    const selected = open === undefined ? undefined : selectedTypeaheadCommand(open);
    return selected === undefined ? undefined : typeaheadCompletion(selected);
  }

  resolveEnter(
    text: string,
  ):
    | { readonly kind: "complete"; readonly text: string }
    | { readonly kind: "submit"; readonly text: string } {
    const argumentOpen =
      this.#argumentState !== undefined && this.#argumentState.suggestions.length > 0
        ? this.#argumentState
        : undefined;
    const argumentSelected =
      argumentOpen === undefined ? undefined : selectedArgumentSuggestion(argumentOpen);
    const commandOpen =
      this.#commandState !== undefined && isTypeaheadOpen(this.#commandState)
        ? this.#commandState
        : undefined;
    const selected = commandOpen === undefined ? undefined : selectedTypeaheadCommand(commandOpen);

    if (
      argumentOpen !== undefined &&
      argumentSelected?.next !== undefined &&
      argumentOpen.completed.length === 0
    ) {
      return {
        kind: "complete",
        text: `${argumentTypeaheadCompletion(argumentOpen, argumentSelected)} `,
      };
    }
    if (
      argumentOpen === undefined &&
      selected !== undefined &&
      this.#provider !== undefined &&
      selected.typeahead !== undefined
    ) {
      return { kind: "complete", text: typeaheadCompletion(selected) };
    }
    const prompt =
      argumentOpen !== undefined && argumentSelected !== undefined
        ? argumentTypeaheadCompletion(argumentOpen, argumentSelected)
        : selected !== undefined && !matchesCommandSpec(text, this.#commands)
          ? typeaheadCompletion(selected).trimEnd()
          : text;
    return { kind: "submit", text: prompt };
  }
}

function matchesCommandSpec(raw: string, commands: readonly PromptCommandSpec[]): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return false;
  for (const spec of commands) {
    for (const alias of [spec.name, ...spec.aliases]) {
      const token = `/${alias}`;
      if (trimmed === token) return true;
      if (spec.takesArgument && trimmed.startsWith(`${token} `)) return true;
    }
  }
  return parsePromptCommand(raw) !== null;
}
