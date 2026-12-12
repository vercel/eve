import type { LanguageModel, ModelMessage } from "ai";

import { ContextContainer } from "#context/container.js";
import { ContextKey, resolveKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import { runInReadOnlyState } from "#context/read-only-state.js";
import {
  AgentSessionRuntimeOverridesKey,
  AuthKey,
  DynamicSubagentAgentConfigKey,
  LiveCacheScopeKey,
  SessionIdKey,
  type HistoryState,
  type LiveDynamicModelSelection,
} from "#context/keys.js";
import { announce, placeAnchored } from "#definitions/messages.js";
import type { CatalogSkill, Route, StepCatalog } from "#shared/step-catalog.js";
import type { WrittenEvent } from "#execution/publish-session-events.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  createFrameworkUserMessage,
  type HarnessModelMessage,
  isUserModelMessage,
  turnAnchorOf,
} from "#harness/messages.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessToolMap } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { compiledBundleOf, SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { digestOf } from "#definitions/memo-version.js";
import type {
  AgentModelOptionsDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  PublicAgentStaticModelDefinition,
  PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { decodeStoredMessage, fromAiSdkMessage } from "#execution/model-port/message-codec.js";
import { isEveMessage } from "#shared/eve-message.js";
import {
  HARNESS_STAGE,
  isBrandedTool,
  normalizeInstructionsInput,
  stagesOf,
  visitHarnessLayers,
  type Harness,
  type HarnessCallContext,
  type HarnessCallOverrides,
  type HarnessContext,
  type HarnessDefinition,
  type HarnessInstructionsContext,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessRequest,
  type HarnessRequestContext,
  type HarnessStage,
  type HarnessToolsContext,
  type InstructionBlock,
  type InstructionsInput,
} from "#shared/harness-definition.js";
import { parseJsonValue, type JsonObject, type JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import {
  coreToolDefinition,
  fromPublicTools,
  harnessContext,
  harnessObserverContext,
  mergeProvidedTools,
  partsOf,
  sectionsOf,
  toPublicTools,
} from "./context.js";

const log = createLogger("harness.step");

export type ModelChoice = LiveDynamicModelSelection;
type ResolvedModelChoice = { readonly choice: ModelChoice; readonly live?: ModelChoice };
type ResolveHarnessModel = (
  result: PublicAgentDynamicModelResult,
) => ResolvedModelChoice | Promise<ResolvedModelChoice>;
export const ChosenModelKey = new ContextKey<{ readonly reference: RuntimeModelReference }>(
  "eve.model",
);

export function once<T>(fn: () => T | Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= Promise.resolve().then(fn));
}

export type ToolEntry = {
  readonly definition: HarnessToolDefinition;
  readonly source?: string;
  readonly route?: Route;
  readonly announcements?: Readonly<Record<string, Announcement>>;
};
export type ToolTable = {
  readonly agentApproval?: ApprovalPolicy;
  readonly catalog?: StepCatalog;
  readonly entries: ReadonlyMap<string, ToolEntry>;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly skills: ReadonlyMap<string, CatalogSkill>;
};
export const EMPTY_TOOLS: ToolTable = { connections: [], entries: new Map(), skills: new Map() };

export type AnchoredEntry = { readonly turnId: string; readonly message: HarnessModelMessage };
export type Section = {
  readonly key: string;
  readonly text: string;
  readonly part: "base" | "own";
  readonly order: number;
  readonly cacheControl?: true;
  readonly staticPrefix?: true;
};
export const SECTION_ORDER = {
  instructions: 10,
  workspace: 20,
  skills: 40,
  dynamicInstructions: 100,
  approvals: 300,
} as const;

export const section = (
  key: string,
  text: string,
  options: {
    readonly cacheControl?: true;
    readonly order: number;
    readonly part?: Section["part"];
    readonly staticPrefix?: true;
  },
): Section => ({
  ...(options.cacheControl === true && { cacheControl: true }),
  key,
  order: options.order,
  part: options.part ?? "base",
  ...(options.staticPrefix === true && { staticPrefix: true }),
  text,
});

export type StepInfo = {
  readonly agentTools: HarnessToolMap;
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId">;
  readonly view?: () => SessionView;
};
export type StepSource = {
  readonly config: { readonly abortSignal?: AbortSignal; readonly tools: HarnessToolMap };
  readonly ctx: ContextAccessor;
  readonly finalReplyOnly: boolean;
  readonly endsTurn?: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId"> & {
    readonly history?: readonly ModelMessage[];
  };
  readonly view?: () => SessionView;
};
export type ValueRun = {
  readonly abortSignal?: AbortSignal;
  readonly conversation: readonly ModelMessage[];
};
export type CallInput = {
  readonly skillCatalog?: ReadonlyMap<string, CatalogSkill>;
  readonly record: readonly HarnessModelMessage[];
  readonly currentInput: ReadonlySet<HarnessModelMessage>;
  readonly historyState: HistoryState;
};
export type CallRecord = {
  readonly record: readonly HarnessModelMessage[];
  readonly historyState: HistoryState;
};
export type CommitInput = {
  readonly written: readonly WrittenEvent[];
  readonly cancelBeforeTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
};
export type Effect = {
  readonly id: string;
  readonly label?: string;
  readonly run: () => Promise<void>;
  readonly blocking?: true;
};
export type ModelRequestWhere = {
  readonly purpose: "turn" | "compaction";
  readonly turnLiveModel?: LanguageModel;
  readonly turnModel?: RuntimeModelReference;
};
export type StepWhere = {
  readonly step?: StepInfo;
  readonly call?: CallInput;
  readonly commit?: CommitInput;
  readonly history?: readonly ModelMessage[];
  readonly model?: ModelRequestWhere;
  readonly signal?: AbortSignal;
};
export type HarnessStepDraft = {
  readonly system: () => Promise<readonly Section[]>;
  readonly tools: () => Promise<ToolTable>;
  readonly context: () => Promise<readonly AnchoredEntry[]>;
  readonly announcements: () => Promise<Readonly<Record<string, Announcement>>>;
};

export class DefinitionFailedError extends Error {
  override readonly name = "DefinitionFailedError";
  readonly definition: string;
  constructor(definition: string, error: unknown) {
    super(toErrorMessage(error), { cause: error });
    this.definition = definition;
  }
}

const DYNAMIC_MODEL_ERROR_CODE = "EVE_DYNAMIC_MODEL_SELECTION_FAILED";
export class DynamicModelSelectionError extends Error {
  readonly code = DYNAMIC_MODEL_ERROR_CODE;
  override readonly name = "DynamicModelSelectionError";
  constructor(error: unknown) {
    super(toErrorMessage(error), { cause: error });
  }
}
export const isDynamicModelSelectionError = (error: unknown): error is DynamicModelSelectionError =>
  error instanceof DynamicModelSelectionError ||
  (typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === DYNAMIC_MODEL_ERROR_CODE);

export type InternalLayerRun = {
  readonly container: ContextReader;
  readonly mode: "evaluate" | "read";
  readonly where: StepWhere;
  readonly model: HarnessModelSnapshot | undefined;
  readonly tools: ToolTable;
  readonly system: readonly Section[];
};
type Resolver<T> = (run: InternalLayerRun, below: () => Promise<T>) => Promise<T> | T;

export type HarnessLayer = {
  readonly id?: string;
  readonly label: string;
  readonly definition?: HarnessDefinition;
  readonly slotIds?: readonly string[];
  readonly install?: (ctx: ContextContainer) => Promise<void>;
  readonly resolveModel?: Resolver<ModelChoice | undefined>;
  readonly resolveTools?: Resolver<ToolTable>;
  readonly resolveSystem?: Resolver<readonly Section[]>;
  readonly resolveContext?: Resolver<readonly AnchoredEntry[]>;
  readonly resolveAnnouncements?: Resolver<Readonly<Record<string, Announcement>>>;
  readonly resolveEffects?: (
    ctx: ContextContainer,
    commit: CommitInput,
    where: { readonly history?: readonly ModelMessage[]; readonly signal?: AbortSignal },
  ) => readonly Effect[];
};

export type HarnessStack = {
  readonly activeStages: number;
  readonly layers: readonly HarnessLayer[];
  readonly naked: boolean;
};
export const EMPTY_STACK: HarnessStack = { activeStages: 0, layers: [], naked: false };

type KeptContext = {
  readonly cleared: number | null;
  readonly turns: readonly { readonly turnId: string; readonly messages: readonly JsonValue[] }[];
};
type KeptModel = { readonly reference: RuntimeModelReference | null; readonly live?: true };

const ContextCacheKey = new ContextKey<Readonly<Record<string, KeptContext>>>(
  "eve.harness.context",
);
const ModelCacheKey = new ContextKey<Readonly<Record<string, KeptModel>>>("eve.harness.model");
const StackShapeKey = new ContextKey<{ readonly shape: string; readonly revision?: string }>(
  "eve.harness.stackShape",
);
const stackShapes = new WeakMap<HarnessStack, string>();
const liveModels = new Map<string, Map<string, ModelChoice>>();

export function invalidateHarnessCaches(
  ctx: ContextContainer,
  stack: HarnessStack,
  revision?: string,
): boolean {
  let shape = stackShapes.get(stack);
  if (shape === undefined) {
    shape = digestOf([
      stack.naked,
      stack.activeStages,
      stack.layers.map(({ id, label, slotIds, definition }) => [
        id ?? null,
        label,
        slotIds ?? [],
        definition === undefined ? null : Object.keys(definition).sort(),
      ]),
    ]);
    stackShapes.set(stack, shape);
  }
  const previous = ctx.get(StackShapeKey);
  const nextRevision = revision ?? previous?.revision;
  if (previous !== undefined && previous.shape === shape && previous.revision === nextRevision)
    return false;
  ctx.set(StackShapeKey, { shape, ...(nextRevision !== undefined && { revision: nextRevision }) });
  ctx.delete(ContextCacheKey);
  ctx.delete(ModelCacheKey);
  ctx.delete(ChosenModelKey);
  const sessionId = ctx.get(SessionIdKey);
  if (sessionId !== undefined) forgetHarnessLive(sessionId);
  return true;
}

export function liveSessionKeyOf(ctx: Pick<ContextReader, "get">, sessionId: string): string {
  const scope = ctx.get(LiveCacheScopeKey) ?? "";
  const auth = ctx.get(AuthKey);
  const principal =
    auth === undefined || auth === null
      ? ""
      : `${auth.authenticator}:${auth.principalType}:${auth.principalId}`;
  return `${scope}\0${sessionId}\0${principal}`;
}

export function deleteLiveSessionKeys<T>(entries: Map<string, T>, sessionId: string): void {
  entries.delete(sessionId);
  const needle = `\0${sessionId}\0`;
  for (const key of entries.keys()) {
    if (key.includes(needle)) entries.delete(key);
  }
}

export function touchLiveSession<T>(entries: Map<string, T>, sessionId: string, value: T): void {
  entries.delete(sessionId);
  entries.set(sessionId, value);
  if (entries.size > 1_024) entries.delete(entries.keys().next().value!);
}

export const forgetHarnessLive = (sessionId: string): void => {
  deleteLiveSessionKeys(liveModels, sessionId);
};

export const modelSnapshotOf = (
  reference: RuntimeModelReference | undefined,
  identity?: { readonly provider?: string },
): HarnessModelSnapshot | undefined =>
  reference === undefined
    ? undefined
    : {
        ...(reference.contextWindowTokens !== undefined && {
          contextWindowTokens: reference.contextWindowTokens,
        }),
        id: reference.id,
        ...(reference.maxOutputTokens !== undefined && {
          maxOutputTokens: reference.maxOutputTokens,
        }),
        ...(identity?.provider !== undefined && { provider: identity.provider }),
        ...(reference.reasoning !== undefined && { reasoning: reference.reasoning }),
      };

const observerCtxFor = (run: InternalLayerRun): HarnessObserverContext =>
  harnessObserverContext(run.container, {
    history: run.where.history ?? run.where.call?.record ?? [],
    ...(run.where.step?.view !== undefined && { view: run.where.step.view().projection.view }),
  });

const toolsCtxFor = (run: InternalLayerRun): HarnessToolsContext => ({
  ...observerCtxFor(run),
  model: run.model,
});

const instructionsCtxFor = (run: InternalLayerRun): HarnessInstructionsContext => ({
  ...toolsCtxFor(run),
  tools: toPublicTools(run.tools),
});

const ctxFor = (run: InternalLayerRun): HarnessContext =>
  harnessContext(run.container, {
    history: run.where.history ?? run.where.call?.record ?? [],
    instructions: partsOf(run.system),
    model: run.model,
    tools: toPublicTools(run.tools),
    ...(run.where.step?.view !== undefined && { view: run.where.step.view().projection.view }),
  });

function publicLayer(
  definition: HarnessDefinition,
  label: string,
  index: number,
  resolveModel: ResolveHarnessModel,
): HarnessLayer {
  const id = `harness:${label}:${index}`;
  const { provideTools, tools, instructions, turnContext, model } = definition;
  const provided =
    provideTools === undefined
      ? undefined
      : new Map<string, ToolEntry>(
          Object.entries(provideTools)
            .filter(([, def]) => def !== undefined)
            .map(([name, def]) => [
              name,
              {
                definition: coreToolDefinition(name, def as ToolDefinition<any, any>),
                source: label,
              },
            ]),
        );
  return {
    definition,
    id,
    label,
    ...((provided !== undefined || tools !== undefined) && {
      resolveTools: async (run, below) => {
        if (tools === undefined) {
          return mergeProvidedTools(await below(), provided!, label);
        }
        let lower: ToolTable | undefined;
        const load = once(async () => {
          const base = await below();
          return (lower =
            provided === undefined ? base : mergeProvidedTools(base, provided, label));
        });
        const chosen = await runInReadOnlyState(
          () =>
            tools(
              toolsCtxFor(run),
              once(async () => toPublicTools(await load())),
            ),
          "tools",
        );
        return fromPublicTools(lower ?? EMPTY_TOOLS, chosen, label);
      },
    }),
    ...(instructions !== undefined && {
      resolveSystem: async (run, below) => {
        if (typeof instructions !== "function") {
          const blocks = normalizeInstructionsInput(instructions, label);
          const lower = await below();
          if (blocks.length === 0) return lower;
          return [
            ...lower,
            ...blocks.map((block, i) =>
              section(label, block.text, {
                ...(block.cacheControl === true && { cacheControl: true }),
                order: SECTION_ORDER.dynamicInstructions + 1 + i,
              }),
            ),
          ];
        }
        let lower: readonly Section[] | undefined;
        const load = once(async () => (lower = await below()));
        const parts = await runInReadOnlyState(
          () =>
            instructions(
              instructionsCtxFor(run),
              once(async () => partsOf(await load())),
            ),
          "instructions",
        );
        return sectionsOf(lower ?? [], parts, label);
      },
    }),
    ...(typeof turnContext === "function" && {
      resolveContext: (run, below) => layerContext(id, label, run, turnContext, below),
    }),
    ...(typeof model === "function" && {
      resolveModel: (run, below) =>
        layerModel(`${id}:model`, `${label}#model`, run, model, below, resolveModel),
    }),
  };
}

export function stackOf(
  entries: readonly {
    readonly harness: Harness;
    readonly implicit?: true;
    readonly label: string;
  }[],
  resolveModel: ResolveHarnessModel = resolveCoreModel,
): HarnessStack {
  const resolved: { readonly definition: HarnessDefinition; readonly label: string }[] = [];
  let terminalPath: string | undefined;
  let activeStages = 0;
  for (const { harness, implicit, label } of entries) {
    if (terminalPath !== undefined && implicit === true) continue;
    terminalPath = visitHarnessLayers(
      harness.layers,
      label,
      (definition) => {
        const stages = stagesOf(definition);
        if (stages !== 0) {
          resolved.push({ definition, label });
          activeStages |= stages;
        }
      },
      terminalPath,
    );
  }
  return {
    activeStages,
    layers: resolved.map(({ definition, label }, i) =>
      publicLayer(definition, label, resolved.length - 1 - i, resolveModel),
    ),
    naked: terminalPath !== undefined,
  };
}

export const sessionHarness = async (ctx: Pick<ContextReader, "get">): Promise<HarnessStack> =>
  (await ctx.get(SessionAgentKey)?.harness()) ?? EMPTY_STACK;

export const hasStage = (stack: HarnessStack, stage: HarnessStage): boolean =>
  (stack.activeStages & HARNESS_STAGE[stage]) !== 0;

export async function runHarnessObservers(
  ctx: ContextContainer,
  events: readonly SessionEvent[],
  history: readonly ModelMessage[] = [],
): Promise<void> {
  if (events.length === 0) return;
  const stack = await sessionHarness(ctx);
  if (!hasStage(stack, "on")) return;
  let observerContext: HarnessObserverContext | undefined;
  await runInReadOnlyState(async () => {
    for (const layer of stack.layers.toReversed()) {
      const handlers = layer.definition?.on as Readonly<Record<string, unknown>> | undefined;
      if (handlers === undefined) continue;
      for (const event of events) {
        const handler = handlers[event.type];
        if (typeof handler !== "function") continue;
        try {
          observerContext ??= harnessObserverContext(ctx, { history });
          await handler(event, observerContext);
        } catch (error) {
          log.warn("Harness event observer failed.", {
            error: toErrorMessage(error),
            event: event.type,
            layer: layer.label,
          });
        }
      }
    }
  });
}

function onion<TLayer, TState, TResult>(
  layers: readonly TLayer[],
  invoke: (
    layer: TLayer,
    state: TState,
    below: (next?: TState) => Promise<TResult>,
    index: number,
  ) => TResult | Promise<TResult>,
  bottom: (state: TState) => TResult | Promise<TResult>,
  memoize = true,
): (index: number, state: TState) => Promise<TResult> {
  const cache = memoize ? new Map<number, Promise<TResult>>() : undefined;
  const runAt = (i: number, s: TState): Promise<TResult> => {
    const hit = cache?.get(i);
    if (hit !== undefined) return hit;
    const p = Promise.resolve().then(() =>
      i >= layers.length
        ? bottom(s)
        : invoke(layers[i]!, s, (ov) => runAt(i + 1, ov === undefined ? s : ov), i),
    );
    cache?.set(i, p);
    return p;
  };
  return runAt;
}

export const runOnion = <TLayer, TState, TResult>(
  layers: readonly TLayer[],
  initial: TState,
  invoke: (
    layer: TLayer,
    state: TState,
    below: (next?: TState) => Promise<TResult>,
    index: number,
  ) => TResult | Promise<TResult>,
  bottom: (state: TState) => TResult | Promise<TResult>,
  memoize = true,
): Promise<TResult> => onion(layers, invoke, bottom, memoize)(0, initial);

const blockingFailures = new WeakMap<object, unknown>();

export function recordBlockingFailure(ctx: object, error: unknown): void {
  if (!blockingFailures.has(ctx)) blockingFailures.set(ctx, error);
}

export function takeBlockingFailure(ctx: object): unknown {
  if (!blockingFailures.has(ctx)) return undefined;
  const error = blockingFailures.get(ctx);
  blockingFailures.delete(ctx);
  return error ?? new Error("A blocking effect failed.");
}

function failRequest(label: string, message: string): never {
  throw new DefinitionFailedError(label, new Error(`Harness request layer "${label}" ${message}`));
}

const FILE_SOURCE_FIELDS: Readonly<Record<string, string>> = {
  base64: "data",
  blob: "ref",
  url: "url",
};

function partPathOf(msgIndex: number, partIndex: number, nestedIndex?: number): string {
  return nestedIndex === undefined
    ? `messages[${msgIndex}].content[${partIndex}]`
    : `messages[${msgIndex}].content[${partIndex}].output[${nestedIndex}]`;
}

function fileSourceIssue(source: unknown): [field: string, expected: string] | undefined {
  if (!isObject(source)) return ["source", "an object"];
  if (typeof source.kind === "string" && Object.hasOwn(FILE_SOURCE_FIELDS, source.kind)) {
    const field = FILE_SOURCE_FIELDS[source.kind]!;
    return typeof source[field] === "string" ? undefined : [`source.${field}`, "a string"];
  }
  if (source.kind !== "provider") return ["source.kind", '"base64", "url", "blob", or "provider"'];
  if (!isObject(source.references)) return ["source.references", "an object"];
  for (const [key, ref] of Object.entries(source.references)) {
    if (typeof ref !== "string") return [`source.references.${key}`, "a string"];
  }
}

function validateMessagePart(
  part: unknown,
  label: string,
  msgIndex: number,
  partIndex: number,
  toolRole: boolean,
  nestedIndex?: number,
): void {
  if (!isObject(part)) {
    failRequest(
      label,
      `field "${partPathOf(msgIndex, partIndex, nestedIndex)}" must be a part object.`,
    );
  }
  if (
    nestedIndex === undefined &&
    toolRole &&
    part.type !== "tool-result" &&
    part.type !== "provider-opaque"
  ) {
    failRequest(
      label,
      `field "${partPathOf(msgIndex, partIndex)}.type" must be "tool-result" or "provider-opaque" for role "tool".`,
    );
  }
  if (
    nestedIndex !== undefined &&
    part.type !== "text" &&
    part.type !== "file" &&
    part.type !== "provider-opaque"
  ) {
    failRequest(
      label,
      `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.type" is invalid (${String(part.type)}).`,
    );
  }
  switch (part.type) {
    case "text":
    case "reasoning":
      if (typeof part.text !== "string") {
        failRequest(
          label,
          `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.text" must be a string.`,
        );
      }
      return;
    case "file": {
      if (typeof part.mediaType !== "string") {
        failRequest(
          label,
          `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.mediaType" must be a string.`,
        );
      }
      const issue = fileSourceIssue(part.source);
      if (issue !== undefined) {
        const [field, expected] = issue;
        failRequest(
          label,
          `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.${field}" must be ${expected}.`,
        );
      }
      return;
    }
    case "tool-call":
    case "tool-result":
      if (typeof part.callId !== "string" || typeof part.toolName !== "string") {
        failRequest(
          label,
          `field "${partPathOf(msgIndex, partIndex)}" must include string "callId" and "toolName".`,
        );
      }
      if (
        part.type === "tool-result" &&
        part.outputKind === "content" &&
        Array.isArray(part.output)
      ) {
        for (let k = 0; k < part.output.length; k += 1) {
          validateMessagePart(part.output[k], label, msgIndex, partIndex, false, k);
        }
      }
      return;
    case "provider-opaque":
      if (typeof part.provider !== "string") {
        failRequest(
          label,
          `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.provider" must be a string.`,
        );
      }
      return;
    default:
      failRequest(
        label,
        `field "${partPathOf(msgIndex, partIndex, nestedIndex)}.type" is invalid (${String(part.type)}).`,
      );
  }
}

function validateHarnessRequest(value: unknown, label: string): HarnessRequest {
  if (!isObject(value)) failRequest(label, "must return a request object.");
  if ("model" in value && value.model !== undefined) {
    failRequest(label, 'cannot set "model"; change models in the "model" or "call" stage instead.');
  }
  if (value.instructions === undefined) failRequest(label, 'field "instructions" is required.');
  let instructions: readonly InstructionBlock[];
  try {
    instructions = normalizeInstructionsInput(
      value.instructions as InstructionsInput,
      `Harness request layer "${label}" field "instructions"`,
    );
  } catch (error) {
    throw new DefinitionFailedError(label, error);
  }
  if (!Array.isArray(value.messages)) {
    failRequest(label, 'field "messages" must be an array.');
  }
  for (let i = 0; i < value.messages.length; i += 1) {
    const msg = value.messages[i];
    if (!isEveMessage(msg)) {
      failRequest(
        label,
        `field "messages[${i}]" must be a valid message with role system, user, assistant, or tool.`,
      );
    }
    if (msg.role !== "tool" && typeof msg.content === "string") continue;
    if (!Array.isArray(msg.content)) {
      failRequest(
        label,
        msg.role === "tool"
          ? `field "messages[${i}].content" must be an array of parts for role "tool".`
          : `field "messages[${i}].content" must be a string or an array of parts.`,
      );
    }
    const toolRole = msg.role === "tool";
    for (let j = 0; j < msg.content.length; j += 1) {
      validateMessagePart(msg.content[j], label, i, j, toolRole);
    }
  }
  if (!isObject(value.tools)) failRequest(label, 'field "tools" must be a tool map object.');
  for (const [name, tool] of Object.entries(value.tools)) {
    if (tool === undefined) continue;
    if (!isObject(tool)) failRequest(label, `field "tools.${name}" must be a HarnessTool object.`);
    if (isBrandedTool(tool) || typeof tool.execute === "function") {
      failRequest(label, `field "tools.${name}" cannot be an executable defineTool() entry.`);
    }
    if (
      typeof tool.name !== "string" ||
      typeof tool.description !== "string" ||
      typeof tool.deferred !== "boolean"
    ) {
      failRequest(
        label,
        `field "tools.${name}" must have string "name", string "description", and boolean "deferred".`,
      );
    }
  }
  if (
    value.maxOutputTokens !== undefined &&
    value.maxOutputTokens !== null &&
    (typeof value.maxOutputTokens !== "number" ||
      !Number.isFinite(value.maxOutputTokens) ||
      value.maxOutputTokens <= 0)
  ) {
    failRequest(label, 'field "maxOutputTokens" must be a positive finite number or null.');
  }
  if (
    value.reasoning !== undefined &&
    typeof value.reasoning !== "string" &&
    !isObject(value.reasoning)
  ) {
    failRequest(label, 'field "reasoning" must be a string or object.');
  }
  if (value.providerOptions !== undefined) {
    if (!isObject(value.providerOptions)) {
      failRequest(label, 'field "providerOptions" must be an object.');
    }
    for (const [ns, opts] of Object.entries(value.providerOptions)) {
      if (opts !== undefined && !isObject(opts)) {
        failRequest(label, `field "providerOptions.${ns}" must be an object.`);
      }
    }
  }
  return { ...value, instructions } as HarnessRequest;
}

export function runRequestStage(
  stack: HarnessStack,
  makeCtx: () => HarnessRequestContext,
  bottom: () => Promise<HarnessRequest>,
): Promise<HarnessRequest> {
  if (!hasStage(stack, "request")) return bottom();
  const layers = stack.layers.flatMap((layer) =>
    typeof layer.definition?.request === "function"
      ? [{ fn: layer.definition.request, label: layer.label }]
      : [],
  );
  if (layers.length === 0) return bottom();
  let ctx: HarnessRequestContext | undefined;
  return runInReadOnlyState(
    () =>
      runOnion(
        layers,
        undefined,
        async ({ fn, label }, _, below) =>
          validateHarnessRequest(await fn((ctx ??= makeCtx()), () => below()), label),
        bottom,
      ),
    "request",
  );
}

type CallRequestBase = Pick<HarnessRequest, "instructions" | "messages"> & {
  readonly tools?: HarnessRequest["tools"];
};

export type CallOverrideKey = keyof HarnessCallOverrides;

export interface CallAttemptRequest extends HarnessRequest {
  readonly model?: PublicAgentStaticModelDefinition;
}

export interface CallAttemptMeta<TTarget = unknown> {
  readonly explicit: ReadonlySet<CallOverrideKey>;
  readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly resolvedTarget?: TTarget;
}

export interface ResolvedCallTarget<TTarget = unknown> {
  readonly model: HarnessModelSnapshot;
  readonly request: HarnessRequest;
  readonly target: TTarget;
}

export interface CallRequestTransition {
  readonly prev: CallRequestBase;
  readonly next: CallRequestBase;
}

function rebaseItems<T>(
  current: readonly T[],
  prev: readonly T[],
  next: readonly T[],
  keepReplaced: boolean,
): readonly T[] {
  if (current === prev) return next;
  if (current.length >= prev.length && prev.every((item, index) => current[index] === item)) {
    return current.length === prev.length ? next : [...next, ...current.slice(prev.length)];
  }
  return keepReplaced ? current : next;
}

export function rebaseCallRequest(
  request: CallAttemptRequest,
  prev: CallRequestBase,
  next: CallRequestBase,
): CallAttemptRequest {
  return {
    ...request,
    instructions: rebaseItems(request.instructions, prev.instructions, next.instructions, true),
    messages: rebaseItems(request.messages, prev.messages, next.messages, false),
    ...(next.tools !== undefined && request.tools === prev.tools && { tools: next.tools }),
  };
}

export function mergeProviderOptionsShallow(
  base: Readonly<Record<string, JsonObject>> | undefined,
  override: Readonly<Record<string, JsonObject>> | undefined,
): Readonly<Record<string, JsonObject>> | undefined {
  if (override === undefined) return base;
  const out: Record<string, JsonObject> = { ...base };
  for (const [namespace, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const prev = out[namespace];
    out[namespace] = prev !== undefined ? { ...prev, ...value } : { ...value };
  }
  return out;
}

function mergeCallOverride(
  base: CallAttemptRequest,
  override: HarnessCallOverrides | undefined,
  explicit: ReadonlySet<CallOverrideKey>,
  explicitProviderOptions: Readonly<Record<string, JsonObject>> | undefined,
): {
  readonly explicit: ReadonlySet<CallOverrideKey>;
  readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly request: CallAttemptRequest;
} {
  if (override === undefined) {
    return {
      explicit,
      ...(explicitProviderOptions !== undefined && { explicitProviderOptions }),
      request: base,
    };
  }
  const nextExplicit = new Set(explicit);
  let nextExplicitProviderOptions = explicitProviderOptions;
  let instructions = base.instructions;
  let messages = base.messages;
  let tools = base.tools;
  let model = base.model;
  let reasoning = base.reasoning;
  let maxOutputTokens = base.maxOutputTokens;
  let providerOptions = base.providerOptions;
  if (override.instructions !== undefined) {
    instructions = normalizeInstructionsInput(override.instructions, "call.instructions");
    nextExplicit.add("instructions");
  }
  if (override.messages !== undefined) {
    messages = override.messages;
    nextExplicit.add("messages");
  }
  if (override.tools !== undefined) {
    tools = override.tools;
    nextExplicit.add("tools");
  }
  if (override.model !== undefined) {
    model = override.model;
    nextExplicit.add("model");
  }
  if (override.reasoning !== undefined) {
    reasoning = override.reasoning;
    nextExplicit.add("reasoning");
  }
  if (override.maxOutputTokens !== undefined) {
    maxOutputTokens = override.maxOutputTokens;
    nextExplicit.add("maxOutputTokens");
  }
  if (override.providerOptions !== undefined) {
    providerOptions = mergeProviderOptionsShallow(base.providerOptions, override.providerOptions);
    nextExplicitProviderOptions = mergeProviderOptionsShallow(
      explicitProviderOptions,
      override.providerOptions,
    );
    nextExplicit.add("providerOptions");
  }
  return {
    explicit: nextExplicit,
    ...(nextExplicitProviderOptions !== undefined && {
      explicitProviderOptions: nextExplicitProviderOptions,
    }),
    request: {
      instructions,
      messages,
      tools,
      ...(model !== undefined && { model }),
      ...(reasoning !== undefined && { reasoning }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      ...(providerOptions !== undefined && { providerOptions }),
    },
  };
}

function stripCallModel(request: CallAttemptRequest): HarnessRequest {
  if (request.model === undefined) return request;
  const { model: _, ...rest } = request;
  return rest;
}

export const runCallStage = <TResult, TTarget = unknown>(
  stack: HarnessStack,
  baseCtx: HarnessCallContext,
  bottom: (request: CallAttemptRequest, meta: CallAttemptMeta<TTarget>) => Promise<TResult>,
  options?: {
    readonly bindCompact?: (
      refresh: (transition: CallRequestTransition) => void,
    ) => Extract<HarnessCallContext, { readonly purpose: "turn" }>["compact"];
    readonly onRefresh?: (refresh: (transition: CallRequestTransition) => void) => void;
    readonly resolveModelSwitch?: (input: {
      readonly current: CallAttemptRequest;
      readonly explicit: ReadonlySet<CallOverrideKey>;
      readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
      readonly model: PublicAgentStaticModelDefinition;
    }) => Promise<ResolvedCallTarget<TTarget>>;
  },
): Promise<TResult> => {
  const emptyMeta: CallAttemptMeta<TTarget> = { explicit: new Set() };
  if (!hasStage(stack, "call")) return bottom(baseCtx.request, emptyMeta);
  const callLayers = stack.layers.flatMap(({ definition }) =>
    definition?.call !== undefined ? [definition.call] : [],
  );
  if (callLayers.length === 0) return bottom(baseCtx.request, emptyMeta);
  let phase: "ready" | "running" | "succeeded" = "ready";
  const refreshes: CallRequestTransition[] = [];
  const pushRefresh = (transition: CallRequestTransition) => {
    refreshes.push(transition);
  };
  options?.onRefresh?.(pushRefresh);
  const compact =
    baseCtx.purpose === "turn"
      ? (options?.bindCompact?.(pushRefresh) ?? baseCtx.compact)
      : undefined;
  const overrideModel = (
    override: PublicAgentStaticModelDefinition | undefined,
    fallback: HarnessModelSnapshot,
  ): HarnessModelSnapshot =>
    override === undefined
      ? fallback
      : typeof override === "string"
        ? override === fallback.id
          ? fallback
          : { id: override }
        : {
            id: "modelId" in override ? String(override.modelId) : fallback.id,
            ...("provider" in override &&
              typeof override.provider === "string" && { provider: override.provider }),
          };
  const makeCtx = (
    request: CallAttemptRequest,
    modelSnapshot: HarnessModelSnapshot,
    explicit: ReadonlySet<CallOverrideKey>,
  ): HarnessCallContext => {
    const staleAnchor =
      explicit.has("model") ||
      explicit.has("messages") ||
      explicit.has("instructions") ||
      explicit.has("tools");
    return Object.create(baseCtx, {
      ...(compact !== undefined && { compact: { enumerable: true, value: compact } }),
      ...(staleAnchor && { estimatedInputTokens: { enumerable: true, value: undefined } }),
      model: { enumerable: true, value: modelSnapshot },
      request: { enumerable: true, value: stripCallModel(request) },
    }) as HarnessCallContext;
  };
  const fresh = (stateEpoch: number, request: CallAttemptRequest) => {
    let current = request;
    for (let i = stateEpoch; i < refreshes.length; i += 1) {
      current = rebaseCallRequest(current, refreshes[i]!.prev, refreshes[i]!.next);
    }
    return current;
  };
  return runOnion(
    callLayers,
    {
      epoch: 0,
      explicit: new Set<CallOverrideKey>() as ReadonlySet<CallOverrideKey>,
      explicitProviderOptions: undefined as Readonly<Record<string, JsonObject>> | undefined,
      modelSnapshot: baseCtx.model,
      request: baseCtx.request as CallAttemptRequest,
      resolvedTarget: undefined as TTarget | undefined,
    },
    (call, state, below) => {
      const current = fresh(state.epoch, state.request);
      const entryEpoch = refreshes.length;
      return call(makeCtx(current, state.modelSnapshot, state.explicit), async (ov) => {
        const base = fresh(entryEpoch, current);
        const nextEpoch = refreshes.length;
        const {
          explicit,
          explicitProviderOptions,
          request: merged,
        } = mergeCallOverride(base, ov, state.explicit, state.explicitProviderOptions);
        const rebased =
          ov !== undefined && nextEpoch > entryEpoch
            ? {
                ...merged,
                ...(ov.instructions !== undefined && {
                  instructions: fresh(entryEpoch, {
                    ...base,
                    instructions: merged.instructions,
                  }).instructions,
                }),
                ...(ov.messages !== undefined && {
                  messages: fresh(entryEpoch, {
                    ...base,
                    messages: merged.messages,
                  }).messages,
                }),
              }
            : merged;
        if (ov?.model !== undefined && options?.resolveModelSwitch !== undefined) {
          const switched = await options.resolveModelSwitch({
            current: rebased,
            explicit,
            ...(explicitProviderOptions !== undefined && { explicitProviderOptions }),
            model: ov.model,
          });
          return below({
            epoch: nextEpoch,
            explicit,
            explicitProviderOptions,
            modelSnapshot: switched.model,
            request: { ...switched.request, model: ov.model },
            resolvedTarget: switched.target,
          });
        }
        return below({
          epoch: nextEpoch,
          explicit,
          explicitProviderOptions,
          modelSnapshot:
            ov?.model !== undefined
              ? overrideModel(ov.model, state.modelSnapshot)
              : state.modelSnapshot,
          request: rebased,
          resolvedTarget: state.resolvedTarget,
        });
      });
    },
    async ({ epoch: stateEpoch, explicit, explicitProviderOptions, request, resolvedTarget }) => {
      if (phase !== "ready") {
        throw new Error(
          'Harness "call" cannot invoke below() during or after a successful model attempt.',
        );
      }
      phase = "running";
      try {
        const result = await bottom(fresh(stateEpoch, request), {
          explicit,
          ...(explicitProviderOptions !== undefined && { explicitProviderOptions }),
          ...(resolvedTarget !== undefined && { resolvedTarget }),
        });
        phase = "succeeded";
        return result;
      } catch (error) {
        phase = "ready";
        throw error;
      }
    },
    false,
  );
};

type RunInput = Pick<InternalLayerRun, "container" | "mode" | "where">;

const makeWhere = (
  step: StepSource,
  extra: { readonly call?: CallInput; readonly run?: ValueRun } = {},
): StepWhere => ({
  call: extra.call,
  history: extra.run?.conversation ?? extra.call?.record ?? step.session.history,
  signal: extra.run?.abortSignal ?? step.config.abortSignal,
  step: {
    agentTools: step.config.tools,
    endsTurn: step.endsTurn ?? false,
    finalReplyOnly: step.finalReplyOnly,
    session: step.session,
    ...(step.view !== undefined && { view: () => step.view!() }),
  },
});

export function harnessStepDraft(
  stack: HarnessStack,
  input: RunInput & { readonly model?: HarnessModelSnapshot },
): HarnessStepDraft {
  if (input.container instanceof ContextContainer) invalidateHarnessCaches(input.container, stack);
  const resolvedModel = input.model ?? modelSnapshotOf(currentModel(input.container));
  const runStageLayers = <T>(
    empty: T,
    key: "resolveTools" | "resolveSystem" | "resolveContext" | "resolveAnnouncements",
    makeRun: () => Promise<InternalLayerRun>,
  ): (() => Promise<T>) =>
    once(async () => {
      const resolved = await makeRun();
      return await runOnion<Resolver<T>, undefined, T>(
        stack.layers.flatMap((layer) => {
          const fn = layer[key] as Resolver<T> | undefined;
          return fn === undefined ? [] : [fn];
        }),
        undefined,
        (fn, _, below) => fn(resolved, () => below()),
        () => empty,
      );
    });
  const baseRun = (tools: ToolTable, system: readonly Section[]): InternalLayerRun => ({
    ...input,
    model: resolvedModel,
    system,
    tools,
  });
  const loadTools = runStageLayers<ToolTable>(EMPTY_TOOLS, "resolveTools", async () =>
    baseRun(EMPTY_TOOLS, []),
  );
  const loadSystem = runStageLayers<readonly Section[]>([], "resolveSystem", async () =>
    baseRun(await loadTools(), []),
  );
  const loadContext = runStageLayers<readonly AnchoredEntry[]>([], "resolveContext", async () =>
    baseRun(await loadTools(), await loadSystem()),
  );
  const loadAnnouncements = runStageLayers<Readonly<Record<string, Announcement>>>(
    {},
    "resolveAnnouncements",
    async () => baseRun(await loadTools(), []),
  );
  return {
    announcements: loadAnnouncements,
    context: loadContext,
    system: loadSystem,
    tools: loadTools,
  };
}

export async function chooseModel(
  stack: HarnessStack,
  ctx: ContextAccessor,
  input: RunInput,
): Promise<ModelChoice | undefined> {
  if (ctx instanceof ContextContainer) invalidateHarnessCaches(ctx, stack);
  const choice = await runOnion<
    Resolver<ModelChoice | undefined>,
    undefined,
    ModelChoice | undefined
  >(
    stack.layers.flatMap((l) => (l.resolveModel !== undefined ? [l.resolveModel] : [])),
    undefined,
    (resolveModel, _, below) =>
      resolveModel({ ...input, model: undefined, system: [], tools: EMPTY_TOOLS }, () => below()),
    () => undefined,
  );
  if (choice !== undefined && (input.where.model?.purpose ?? "turn") === "turn") {
    ctx.set(ChosenModelKey, { reference: choice.reference });
  }
  return choice;
}

export const givenModel = (ctx: Pick<ContextReader, "get">): RuntimeModelReference | undefined =>
  ctx.get(AgentSessionRuntimeOverridesKey)?.model ?? ctx.get(DynamicSubagentAgentConfigKey)?.model;

export const currentModel = (ctx: Pick<ContextReader, "get">): RuntimeModelReference | undefined =>
  ctx.get(ChosenModelKey)?.reference ?? givenModel(ctx) ?? compiledBundleOf(ctx)?.turnAgent.model;

export const effectiveModelId = (ctx: Pick<ContextReader, "get">): string | undefined =>
  currentModel(ctx)?.id;

export const stepDraft = async (step: StepSource, call?: CallInput): Promise<HarnessStepDraft> =>
  harnessStepDraft(await sessionHarness(step.ctx), {
    container: step.ctx,
    mode: "read",
    where: makeWhere(step, { call }),
  });

export async function evaluateStepValues(
  step: StepSource,
  run: ValueRun,
  options?: { readonly keepModel?: boolean },
): Promise<void> {
  const container = step.ctx as ContextContainer;
  const stack = await sessionHarness(container);
  const input: RunInput = { container, mode: "evaluate", where: makeWhere(step, { run }) };
  if (options?.keepModel !== true) await chooseModel(stack, container, input);
  const draft = harnessStepDraft(stack, input);
  await draft.tools();
  await draft.system();
  for (const r of await Promise.allSettled([draft.context(), draft.announcements()]))
    if (r.status === "rejected") throw r.reason;
}

const runStepModel = async (step: StepSource, mode: "evaluate" | "read", run?: ValueRun) =>
  chooseModel(await sessionHarness(step.ctx), step.ctx as ContextContainer, {
    container: step.ctx,
    mode,
    where: makeWhere(step, { run }),
  });

export const evaluateStepModel = (step: StepSource, run: ValueRun) =>
  runStepModel(step, "evaluate", run);
export const stepModel = (step: StepSource) => runStepModel(step, "read");
export const evaluateValues = (ctx: ContextContainer, run: ValueRun) =>
  evaluateStepValues(
    {
      config: { tools: new Map() },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: ctx.get(SessionIdKey) ?? "" },
    },
    run,
  );

export function stepCatalogFromTable(table: ToolTable, subagent: boolean): StepCatalog {
  if (table.catalog !== undefined) return table.catalog;
  return buildCoreStepCatalog(
    new Map(
      [...table.entries]
        .filter(
          ([, e]) =>
            !subagent ||
            (e.definition.rootOnly !== true &&
              e.definition.availableInSubagents !== false &&
              e.definition.behavior?.availability.includes("root-session") !== true),
        )
        .map(([name, e]) => [name, e.definition]),
    ),
  );
}

export async function stepCatalog(step: StepSource): Promise<StepCatalog> {
  return stepCatalogFromTable(
    await (await stepDraft(step)).tools(),
    step.session.rootSessionId !== undefined,
  );
}

function buildCoreStepCatalog(entries: ReadonlyMap<string, HarnessToolDefinition>): StepCatalog {
  const deferred = new Map<string, HarnessToolDefinition>();
  const advertised = new Map<string, HarnessToolDefinition>();
  for (const [name, def] of entries) (def.deferred === true ? deferred : advertised).set(name, def);
  const base = {
    agentApproval: undefined,
    channels: [],
    connections: [],
    deferred,
    describe: (def: HarnessToolDefinition) => def.description,
    entries,
    get: (name: string) => entries.get(name),
    registry: undefined,
    skills: new Map(),
    subagent: false,
  };
  return {
    ...base,
    advertised,
    callable: base,
    narrow: (excluded) =>
      buildCoreStepCatalog(new Map([...entries].filter(([name]) => !excluded.has(name)))),
    resolve: (call) => {
      const definition = entries.get(call.toolName);
      return definition === undefined ? undefined : { call, definition, input: call.input };
    },
  };
}

export const stepSystem = async (step: StepSource, draft?: HarnessStepDraft) =>
  partsOf(await (draft ?? (await stepDraft(step))).system());

export async function stepMessages(
  draft: HarnessStepDraft,
  input: {
    readonly call: CallInput;
    readonly project: (record: readonly HarnessModelMessage[]) => HarnessModelMessage[];
  },
): Promise<CallRecord & { readonly view: readonly HarnessModelMessage[] }> {
  const announcements = { ...(await draft.announcements()) };
  for (const { announcements: own } of (await draft.tools()).entries.values()) {
    for (const [key, entry] of Object.entries(own ?? {})) announcements[key] ??= entry;
  }
  const record = announce(
    { historyState: input.call.historyState, record: input.call.record },
    input.call.currentInput,
    announcements,
  );
  return { ...record, view: placeAnchored(input.project(record.record), await draft.context()) };
}

async function layerContext(
  id: string,
  label: string,
  run: InternalLayerRun,
  turnContext: NonNullable<HarnessDefinition["turnContext"]>,
  below: () => Promise<readonly AnchoredEntry[]>,
): Promise<readonly AnchoredEntry[]> {
  const ctx = ctxFor(run);
  const loadBelow = once(below);
  const msgs = run.where.call?.record ?? run.where.history;
  const visible =
    msgs === undefined
      ? undefined
      : new Set(
          msgs
            .map((m) => turnAnchorOf(m as HarnessModelMessage))
            .filter((t): t is string => t !== undefined),
        );
  const turnId = ctx.turn?.status === "settled" ? undefined : ctx.turn?.id;
  const reactionsKey = resolveKey("eve.reactions") as
    | ContextKey<{ readonly latest?: Readonly<Record<string, number>> }>
    | undefined;
  const cleared =
    (reactionsKey === undefined ? undefined : run.container.get(reactionsKey))?.latest?.[
      "context.settled:clear"
    ] ?? null;
  const cache = run.container.get(ContextCacheKey) ?? {};
  const earlier = cache[id];
  let retained = (earlier?.cleared === cleared ? earlier.turns : []).filter(
    (t) => t.turnId === turnId || visible === undefined || visible.has(t.turnId),
  );
  if (run.mode === "evaluate") {
    let dirty =
      earlier !== undefined &&
      (earlier.cleared !== cleared || retained.length !== earlier.turns.length);
    if (turnId !== undefined && !retained.some((t) => t.turnId === turnId)) {
      try {
        const produced = await turnContext(
          ctx,
          once(async () =>
            (await loadBelow())
              .filter((e) => e.turnId === turnId)
              .map((e) => fromAiSdkMessage(e.message)),
          ),
        );
        const json = parseJsonValue(JSON.parse(JSON.stringify(produced))) as readonly JsonValue[];
        retained = [...retained, { messages: json, turnId }];
        dirty = true;
      } catch (error) {
        log.error(`Harness turnContext "${label}" failed; the turn fails.`, {
          error: toErrorMessage(error),
        });
        throw new DefinitionFailedError(label, error);
      }
    }
    if (dirty && run.container.get(SessionIdKey) !== undefined) {
      (run.container as ContextContainer).set(ContextCacheKey, {
        ...run.container.get(ContextCacheKey),
        [id]: { cleared, turns: retained },
      });
    }
  }
  const answered = new Set(retained.map((t) => t.turnId));
  const lower =
    visible !== undefined && [...visible].every((t) => answered.has(t))
      ? []
      : (await loadBelow()).filter((e) => !answered.has(e.turnId));
  return [
    ...lower,
    ...retained.flatMap(({ messages: list, turnId: t }) =>
      list.flatMap((value) => {
        if (!isEveMessage(value)) return [];
        const m = decodeStoredMessage(value);
        return [
          {
            message:
              m.role !== "user" || isUserModelMessage(m)
                ? (m as HarnessModelMessage)
                : createFrameworkUserMessage("context.instruction", m.content),
            turnId: t,
          },
        ];
      }),
    ),
  ];
}

const isSelection = (
  value: PublicAgentDynamicModelResult,
): value is PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition> =>
  typeof value === "object" && value !== null && "model" in value;

function definedModelOptions({
  gatewayAgentTag,
  providerOptions,
  promptCache,
}: AgentModelOptionsDefinition) {
  return {
    ...(gatewayAgentTag !== undefined && { gatewayAgentTag }),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(promptCache !== undefined && { promptCache }),
  };
}

function modelResultOf(choice: ModelChoice | undefined): PublicAgentDynamicModelResult | undefined {
  if (choice === undefined) return undefined;
  const { reasoning, contextWindowTokens: cw, id } = choice.reference;
  const model = (choice.model ?? id) as PublicAgentTurnModelDefinition;
  const options = definedModelOptions(choice.reference);
  const hasOptions = Object.keys(options).length > 0;
  return reasoning === undefined && cw === undefined && !hasOptions
    ? (model as PublicAgentDynamicModelResult)
    : {
        model,
        ...(reasoning !== undefined && { reasoning }),
        ...(cw !== undefined && { modelContextWindowTokens: cw }),
        ...(hasOptions && { modelOptions: options }),
      };
}

function mergeModelOptions(
  under: ModelChoice,
  chosen: PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition>,
): ModelChoice {
  const reference = {
    ...under.reference,
    ...(chosen.reasoning !== undefined && { reasoning: chosen.reasoning }),
    ...(chosen.modelContextWindowTokens !== undefined && {
      contextWindowTokens: chosen.modelContextWindowTokens,
    }),
    ...definedModelOptions(chosen.modelOptions ?? {}),
  };
  return under.model === undefined ? { reference } : { model: under.model, reference };
}

function resolveCoreModel(result: PublicAgentDynamicModelResult): ResolvedModelChoice {
  if (typeof result === "string") return { choice: { reference: { id: result } } };
  if (typeof result === "object" && result !== null && "modelId" in result) {
    const choice: ModelChoice = {
      model: result as LanguageModel,
      reference: { id: String((result as { readonly modelId: unknown }).modelId) },
    };
    return { choice, live: choice };
  }
  if (isSelection(result)) {
    const merged = mergeModelOptions(resolveCoreModel(result.model).choice, result);
    return merged.model === undefined ? { choice: merged } : { choice: merged, live: merged };
  }
  throw new Error(
    "An embedded harness model must return a model ID, a language model, or options for one.",
  );
}

async function layerModel(
  id: string,
  label: string,
  run: InternalLayerRun,
  model: NonNullable<HarnessDefinition["model"]>,
  below: () => Promise<ModelChoice | undefined>,
  resolveModel: ResolveHarnessModel,
): Promise<ModelChoice | undefined> {
  const purpose = run.where.model?.purpose ?? "turn";
  const turnLiveModel = run.where.model?.turnLiveModel;
  const turnModel = run.where.model?.turnModel;
  const loadBelow = once(below);
  const sessionId = run.container.get(SessionIdKey);
  if (sessionId === undefined) return await loadBelow();
  const liveKey = liveSessionKeyOf(run.container, sessionId);
  const cache = purpose === "turn" ? (run.container.get(ModelCacheKey) ?? {}) : undefined;
  const existing = cache?.[id];
  if (purpose === "turn" && run.mode === "read") {
    if (existing?.reference == null) return await loadBelow();
    if (existing.live !== true) return { reference: existing.reference };
    const entries = liveModels.get(liveKey);
    const live = entries?.get(id);
    if (entries !== undefined && live !== undefined) {
      touchLiveSession(liveModels, liveKey, entries);
      return live;
    }
  }
  try {
    let under: ModelChoice | undefined;
    let called = false;
    const fallback: ModelChoice | undefined =
      purpose === "compaction" && turnModel !== undefined
        ? { ...(turnLiveModel !== undefined && { model: turnLiveModel }), reference: turnModel }
        : undefined;
    const belowResult = once(
      async () => ((called = true), modelResultOf((under = await loadBelow()) ?? fallback)),
    );
    const chosen = await runInReadOnlyState(
      () =>
        model(
          { ...observerCtxFor(run), purpose, ...(turnModel !== undefined && { turnModel }) },
          belowResult,
        ),
      "model",
    );
    let choice: ModelChoice | undefined;
    let live: ModelChoice | undefined;
    const effective = under ?? fallback;
    if (chosen !== undefined && !(called && chosen === (await belowResult()))) {
      ({ choice, live } =
        called &&
        effective !== undefined &&
        isSelection(chosen) &&
        chosen.model === (effective.model ?? effective.reference.id)
          ? {
              choice: mergeModelOptions(effective, chosen),
              live: mergeModelOptions(effective, chosen),
            }
          : await resolveModel(chosen));
    }
    if (purpose === "turn") {
      (run.container as ContextContainer).set(ModelCacheKey, {
        ...run.container.get(ModelCacheKey),
        [id]: {
          ...(live !== undefined && { live: true as const }),
          reference: choice?.reference ?? null,
        },
      });
      if (live === undefined) liveModels.get(liveKey)?.delete(id);
      else {
        const entries = liveModels.get(liveKey) ?? new Map<string, ModelChoice>();
        touchLiveSession(liveModels, liveKey, entries);
        entries.set(id, live);
      }
    }
    return choice ?? (await loadBelow());
  } catch (error) {
    if (run.mode === "evaluate") {
      log.error(`Harness model "${label}" failed; the turn fails.`, {
        error: toErrorMessage(error),
      });
      throw new DefinitionFailedError(label, error);
    }
    log.warn(`Harness model "${label}" didn't evaluate for this step.`, {
      error: toErrorMessage(error),
    });
    return existing?.reference != null ? { reference: existing.reference } : await loadBelow();
  }
}
