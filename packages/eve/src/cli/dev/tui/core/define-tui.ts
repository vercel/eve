import type { AgentInfoResult, Client } from "#client/index.js";
import type { SessionStore, SessionStoreSnapshot } from "#client/session-store.js";
import type { SendTurnPayload } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";

import type { PromptArgumentSuggestion } from "../composer/argument-typeahead.js";
import type { TurnClock } from "../session/turn-clock.js";
import type { TerminalKey } from "../terminal/key-stream.js";
import type { LineState } from "../terminal/line-editor.js";
import type { Theme } from "../terminal/theme.js";
import type { PreviousBlock } from "../transcript/blocks.js";
import type { Block, DisplayBlock, RenderBlockContext } from "../transcript/block-types.js";
import type { AgentTUIConversationView, TokenUsage } from "../transcript/conversation-view.js";
import type { TaskEntry } from "../transcript/task-activity.js";

export type TuiStartupPhase =
  | "installing"
  | "starting"
  | "compiling"
  | "connecting"
  | "loading"
  | "updating";

export interface TuiAgentHeader {
  readonly name: string;
  readonly serverUrl: string;
  readonly info?: AgentInfoResult;
  readonly localDevelopment?: boolean;
}

export interface TuiToolApprovalRequest {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly prompt: string;
  readonly input: unknown;
}

export interface TuiToolApprovalResponse {
  readonly approved: boolean;
  readonly reason?: string;
}

export interface TuiInputQuestion {
  readonly requestId: string;
  readonly prompt: string;
  readonly display: "select" | "text";
  readonly options?: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly style?: "primary" | "danger" | "default";
  }>;
  readonly initialOptionId?: string;
  readonly allowFreeform?: boolean;
}

export interface TuiInputQuestionResponse {
  readonly optionId?: string;
  readonly text?: string;
}

const TUI_DEFINITION: unique symbol = Symbol.for("eve:tui");

export interface TuiCommandOutcome {
  readonly summary?: string;
  readonly message?: string;
  readonly failed?: boolean;
  readonly exit?: boolean;
  readonly draft?: string;
}

export interface TuiCommand {
  readonly description: string;
  readonly aliases?: readonly string[];
  readonly argumentHint?: string;
  readonly takesArgument?: boolean;
  readonly history?: "keep" | "omit";
  readonly typeahead?: {
    readonly maxArguments: number;
    readonly loadingLabel: string;
  };
  readonly suggest?: (
    argument: string,
    ctx: TuiContext,
  ) => readonly PromptArgumentSuggestion[] | Promise<readonly PromptArgumentSuggestion[]>;
  readonly run: (
    argument: string,
    ctx: TuiContext,
  ) => TuiCommandOutcome | void | Promise<TuiCommandOutcome | void>;
}

export interface TuiOverlay {
  readonly render: (ctx: TuiRenderContext) => string[];
  readonly onKey: (key: TerminalKey, close: () => void) => boolean | void;
}

export interface TuiOverlayHandle {
  close(): void;
}

export interface TuiAltScreenView {
  readonly mouse?: boolean;
  readonly render: (ctx: TuiRenderContext) => string[];
  readonly onKey: (key: TerminalKey, close: () => void) => boolean | void;
}

export interface TuiContext {
  readonly store: SessionStore;
  readonly client: Client | undefined;
  readonly theme: Theme;
  readonly width: () => number;
  readonly height: () => number;
  readonly requestRender: () => void;
  readonly notify: (text: string) => void;
  readonly pushBlock: (block: Block) => void;
  readonly upsertBlock: (block: Block) => void;
  readonly removeBlock: (id: string) => void;
  readonly getDraft: () => string;
  readonly setDraft: (text: string) => void;
  readonly setAgentHeader: (header: TuiAgentHeader) => void;
  readonly setStartupPhase: (phase: TuiStartupPhase | undefined) => void;
  readonly pushOverlay: (overlay: TuiOverlay) => TuiOverlayHandle;
  readonly enterAltScreen: (view: TuiAltScreenView) => TuiOverlayHandle;
  readonly askApproval: (request: TuiToolApprovalRequest) => Promise<TuiToolApprovalResponse>;
  readonly askQuestion: (
    question: TuiInputQuestion,
  ) => Promise<TuiInputQuestionResponse | undefined>;
  readonly withExclusiveTerminal: <T>(task: () => Promise<T>) => Promise<T>;
  readonly submit: (text: string) => void;
  readonly cancel: () => void;
  readonly resetSession: () => void;
  readonly exit: () => void;
  readonly commands: () => ReadonlyMap<string, TuiCommand>;
}

export interface TuiRenderContext {
  readonly store: SessionStore;
  readonly snapshot: SessionStoreSnapshot;
  readonly view: AgentTUIConversationView | undefined;
  readonly usage: TokenUsage;
  readonly lastStepUsage:
    | { readonly inputTokens?: number; readonly outputTokens?: number }
    | undefined;
  readonly agentHeader: TuiAgentHeader | undefined;
  readonly tasks: readonly TaskEntry[];
  readonly working: boolean;
  readonly startupPhase: TuiStartupPhase | undefined;
  readonly exitArmed: boolean;
  readonly editor: LineState;
  readonly caretVisible: boolean;
  readonly theme: Theme;
  readonly width: number;
  readonly height: number;
  readonly turnClock: TurnClock;
}

export interface TuiKeyContext {
  readonly key: TerminalKey;
  readonly editor: LineState;
  readonly modalOpen: boolean;
  readonly ctx: TuiContext;
}

export interface TuiToolBlockContext {
  readonly block: DisplayBlock;
  readonly width: number;
  readonly theme: Theme;
  readonly previous: PreviousBlock | undefined;
  readonly renderContext: RenderBlockContext;
}

export interface TuiSendContext {
  readonly payload: SendTurnPayload;
  readonly ctx: TuiContext;
}

export type TuiEvent =
  | { readonly type: "session-change"; readonly sessionId: string | undefined }
  | { readonly type: "turn-settled"; readonly elapsedMs: number; readonly usage: TokenUsage }
  | { readonly type: "stream-event"; readonly event: SessionStreamEvent };

export type TuiSlotHandler = (ctx: TuiRenderContext, next: () => string[]) => string[];
export type TuiToolBlockHandler = (ctx: TuiToolBlockContext, next: () => string[]) => string[];
export type TuiKeyHandler = (ctx: TuiKeyContext, next: () => boolean) => boolean;
export type TuiPrepareSendHandler = (
  ctx: TuiSendContext,
  next: (payload: SendTurnPayload) => Promise<SendTurnPayload>,
) => Promise<SendTurnPayload>;
export type TuiEventHandler = (event: TuiEvent, ctx: TuiContext) => void;
export type TuiHideBlockHandler = (block: Block) => boolean;

export interface TuiLayerDefinition {
  readonly use?: readonly TuiDefinition[];
  readonly commands?: Readonly<Record<string, TuiCommand | undefined>>;
  readonly onKey?: TuiKeyHandler;
  readonly prepareSend?: TuiPrepareSendHandler;
  readonly onEvent?: TuiEventHandler;
  readonly hideBlock?: TuiHideBlockHandler;
  readonly header?: TuiSlotHandler;
  readonly toolBlock?: TuiToolBlockHandler;
  readonly abovePrompt?: TuiSlotHandler;
  readonly overlay?: TuiSlotHandler;
  readonly prompt?: TuiSlotHandler;
  readonly statusLine?: TuiSlotHandler;
}

export interface TuiDefinition {
  readonly [TUI_DEFINITION]: true;
  readonly layers: readonly TuiLayerDefinition[];
}

export type TuiInput =
  | TuiLayerDefinition
  | TuiDefinition
  | readonly (TuiLayerDefinition | TuiDefinition)[];

const ALLOWED_KEYS = new Set<string>([
  "use",
  "commands",
  "onKey",
  "prepareSend",
  "onEvent",
  "hideBlock",
  "header",
  "toolBlock",
  "abovePrompt",
  "overlay",
  "prompt",
  "statusLine",
]);

const FUNCTION_STAGES = new Set<string>([
  "onKey",
  "prepareSend",
  "onEvent",
  "hideBlock",
  "header",
  "toolBlock",
  "abovePrompt",
  "overlay",
  "prompt",
  "statusLine",
]);

export function isTuiDefinition(value: unknown): value is TuiDefinition {
  return typeof value === "object" && value !== null && TUI_DEFINITION in value;
}

function validateLayer(layer: TuiLayerDefinition): TuiLayerDefinition {
  if (typeof layer !== "object" || layer === null || Array.isArray(layer)) {
    throw new Error("defineTui() takes a layer object, a defineTui() value, or an array of them.");
  }
  for (const [key, value] of Object.entries(layer)) {
    if (value === undefined) continue;
    if (!ALLOWED_KEYS.has(key)) {
      const list = [...ALLOWED_KEYS].join(", ");
      throw new Error(`A TUI layer has no "${key}" property. Allowed properties: ${list}.`);
    }
    if (key === "use") {
      if (!Array.isArray(value) || value.some((item) => !isTuiDefinition(item))) {
        throw new Error('TUI layer "use" must be an array of defineTui() values.');
      }
      continue;
    }
    if (key === "commands") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error('TUI layer "commands" must be a record of command definitions.');
      }
      for (const [cmdName, cmd] of Object.entries(value)) {
        if (cmd === undefined) continue;
        if (
          typeof cmd !== "object" ||
          cmd === null ||
          typeof (cmd as { description?: unknown }).description !== "string" ||
          typeof (cmd as { run?: unknown }).run !== "function"
        ) {
          throw new Error(
            `TUI command "${cmdName}" must be an object with a string "description" and function "run".`,
          );
        }
      }
      continue;
    }
    if (FUNCTION_STAGES.has(key) && typeof value !== "function") {
      throw new Error(`TUI layer "${key}" must be a function.`);
    }
  }
  return Object.freeze({ ...layer });
}

export function defineTui(input: TuiInput): TuiDefinition {
  const items = Array.isArray(input) ? input : [input];
  const layers: TuiLayerDefinition[] = [];
  for (const item of items) {
    if (isTuiDefinition(item)) {
      layers.push(...item.layers);
    } else {
      layers.push(validateLayer(item));
    }
  }
  return Object.freeze({
    [TUI_DEFINITION]: true as const,
    layers: Object.freeze(layers),
  });
}

const MAX_LAYER_DEPTH = 64;

export function flattenTuiLayers(definition: TuiDefinition): readonly TuiLayerDefinition[] {
  const out: TuiLayerDefinition[] = [];
  const visiting = new Set<TuiLayerDefinition>();
  const visit = (layers: readonly TuiLayerDefinition[], depth: number) => {
    if (depth > MAX_LAYER_DEPTH) {
      throw new Error(`TUI layer nesting exceeds maximum depth of ${MAX_LAYER_DEPTH}.`);
    }
    for (const layer of layers) {
      if (visiting.has(layer)) {
        throw new Error("Circular TUI layer reference detected.");
      }
      visiting.add(layer);
      if (layer.use !== undefined) {
        for (const child of layer.use) visit(child.layers, depth + 1);
      }
      visiting.delete(layer);
      out.push(layer);
    }
  };
  visit(definition.layers, 0);
  return out;
}

export interface ComposedTui {
  readonly commands: ReadonlyMap<string, TuiCommand>;
  readonly disabledCommands: ReadonlySet<string>;
  readonly onKey: (ctx: TuiKeyContext, base: () => boolean) => boolean;
  readonly prepareSend: (
    ctx: TuiSendContext,
    base: (payload: SendTurnPayload) => Promise<SendTurnPayload>,
  ) => Promise<SendTurnPayload>;
  readonly onEvent: (event: TuiEvent, ctx: TuiContext) => void;
  readonly hideBlock: (block: Block) => boolean;
  readonly header: (ctx: TuiRenderContext, base: () => string[]) => string[];
  readonly toolBlock: (ctx: TuiToolBlockContext, base: () => string[]) => string[];
  readonly abovePrompt: (ctx: TuiRenderContext, base: () => string[]) => string[];
  readonly overlay: (ctx: TuiRenderContext, base: () => string[]) => string[];
  readonly prompt: (ctx: TuiRenderContext, base: () => string[]) => string[];
  readonly statusLine: (ctx: TuiRenderContext, base: () => string[]) => string[];
}

function composeSync<TCtx, TResult>(
  handlers: readonly ((ctx: TCtx, next: () => TResult) => TResult)[],
): (ctx: TCtx, base: () => TResult) => TResult {
  return (ctx, base) => {
    const dispatch = (index: number): TResult => {
      if (index < 0) return base();
      return handlers[index]!(ctx, () => dispatch(index - 1));
    };
    return dispatch(handlers.length - 1);
  };
}

function composePrepareSend(
  handlers: readonly TuiPrepareSendHandler[],
): (
  ctx: TuiSendContext,
  base: (payload: SendTurnPayload) => Promise<SendTurnPayload>,
) => Promise<SendTurnPayload> {
  return (ctx, base) => {
    const dispatch = (index: number, payload: SendTurnPayload): Promise<SendTurnPayload> => {
      if (index < 0) return base(payload);
      return handlers[index]!({ ...ctx, payload }, (nextPayload) =>
        dispatch(index - 1, nextPayload),
      );
    };
    return dispatch(handlers.length - 1, ctx.payload);
  };
}

export function composeTui(definition: TuiDefinition): ComposedTui {
  const layers = flattenTuiLayers(definition);
  const commands = new Map<string, TuiCommand>();
  const disabledCommands = new Set<string>();
  const onKeyHandlers: TuiKeyHandler[] = [];
  const prepareSendHandlers: TuiPrepareSendHandler[] = [];
  const onEventHandlers: TuiEventHandler[] = [];
  const hideBlockHandlers: TuiHideBlockHandler[] = [];
  const headerHandlers: TuiSlotHandler[] = [];
  const toolBlockHandlers: TuiToolBlockHandler[] = [];
  const abovePromptHandlers: TuiSlotHandler[] = [];
  const overlayHandlers: TuiSlotHandler[] = [];
  const promptHandlers: TuiSlotHandler[] = [];
  const statusLineHandlers: TuiSlotHandler[] = [];

  for (const layer of layers) {
    if (layer.commands !== undefined) {
      for (const [name, command] of Object.entries(layer.commands)) {
        if (command === undefined) {
          commands.delete(name);
          disabledCommands.add(name);
        } else {
          disabledCommands.delete(name);
          commands.set(name, command);
        }
      }
    }
    if (layer.onKey !== undefined) onKeyHandlers.push(layer.onKey);
    if (layer.prepareSend !== undefined) prepareSendHandlers.push(layer.prepareSend);
    if (layer.onEvent !== undefined) onEventHandlers.push(layer.onEvent);
    if (layer.hideBlock !== undefined) hideBlockHandlers.push(layer.hideBlock);
    if (layer.header !== undefined) headerHandlers.push(layer.header);
    if (layer.toolBlock !== undefined) toolBlockHandlers.push(layer.toolBlock);
    if (layer.abovePrompt !== undefined) abovePromptHandlers.push(layer.abovePrompt);
    if (layer.overlay !== undefined) overlayHandlers.push(layer.overlay);
    if (layer.prompt !== undefined) promptHandlers.push(layer.prompt);
    if (layer.statusLine !== undefined) statusLineHandlers.push(layer.statusLine);
  }

  return {
    commands,
    disabledCommands,
    onKey: composeSync(onKeyHandlers),
    prepareSend: composePrepareSend(prepareSendHandlers),
    onEvent: (event, ctx) => {
      for (const handler of onEventHandlers) {
        try {
          handler(event, ctx);
        } catch {
          continue;
        }
      }
    },
    hideBlock: (block) => hideBlockHandlers.some((handler) => handler(block)),
    header: composeSync(headerHandlers),
    toolBlock: composeSync(toolBlockHandlers),
    abovePrompt: composeSync(abovePromptHandlers),
    overlay: composeSync(overlayHandlers),
    prompt: composeSync(promptHandlers),
    statusLine: composeSync(statusLineHandlers),
  };
}
