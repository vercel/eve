import type { LanguageModel, ModelMessage } from "ai";

import { ContextContainer } from "#context/container.js";
import { ContextKey, resolveKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import {
  AgentSessionRuntimeOverridesKey,
  DynamicSubagentAgentConfigKey,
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
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { digestOf } from "#definitions/memo-version.js";
import type {
  AgentModelOptionsDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { toErrorMessage } from "#shared/errors.js";
import { bytesToBase64 } from "#shared/bytes.js";
import {
  HARNESS_STAGE,
  stagesOf,
  type Harness,
  type HarnessCallContext,
  type HarnessCallRequest,
  type HarnessContext,
  type HarnessDefinition,
  type HarnessInstructionsContext,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessStage,
  type HarnessToolsContext,
} from "#shared/harness-definition.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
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
  options: { readonly order: number; readonly part?: Section["part"] },
): Section => ({ key, order: options.order, part: options.part ?? "base", text });

export function orderedSections(sections: readonly Section[]): readonly Section[] {
  const sorted = sections
    .map((entry, index) => ({ index, entry }))
    .sort((a, b) => a.entry.order - b.entry.order || a.index - b.index)
    .map(({ entry }) => entry);
  return [...sorted.filter((e) => e.part === "base"), ...sorted.filter((e) => e.part === "own")];
}

export function renderSystem(sections: readonly Section[]): string | readonly string[] {
  const ordered = orderedSections(sections);
  const joined = ordered
    .filter((e) => e.part === "base" && e.text !== "")
    .map((e) => e.text)
    .join("\n\n");
  const own = ordered.filter((e) => e.part === "own").map((e) => e.text);
  return own.length === 0 ? joined : [joined, ...own];
}

export type StepInfo = {
  readonly agentTools: HarnessToolMap;
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: Pick<HarnessSession, "rootSessionId">;
  readonly view?: () => SessionView;
};
export type StepSource = {
  readonly config: { readonly abortSignal?: AbortSignal; readonly tools: HarnessToolMap };
  readonly ctx: ContextReader;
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

export function touchLiveSession<T>(entries: Map<string, T>, sessionId: string, value: T): void {
  entries.delete(sessionId);
  entries.set(sessionId, value);
  if (entries.size > 1_024) entries.delete(entries.keys().next().value!);
}

export const forgetHarnessLive = (sessionId: string): void => {
  liveModels.delete(sessionId);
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
  const { provideTools, tools, instructions, context, model } = definition;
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
        const chosen = await tools(
          toolsCtxFor(run),
          once(async () => toPublicTools(await load())),
        );
        return fromPublicTools(lower ?? EMPTY_TOOLS, chosen, label);
      },
    }),
    ...(instructions !== undefined && {
      resolveSystem: async (run, below) => {
        if (typeof instructions === "string") {
          return [
            ...(await below()),
            section(label, instructions, { order: SECTION_ORDER.dynamicInstructions + 1 }),
          ];
        }
        let lower: readonly Section[] | undefined;
        const load = once(async () => (lower = await below()));
        const parts = await instructions(
          instructionsCtxFor(run),
          once(async () => partsOf(await load())),
        );
        return sectionsOf(lower ?? [], parts, label);
      },
    }),
    ...(typeof context === "function" && {
      resolveContext: (run, below) => layerContext(id, label, run, context, below),
    }),
    ...(typeof model === "function" && {
      resolveModel: (run, below) =>
        layerModel(`${id}:model`, `${label}#model`, run, model, below, resolveModel),
    }),
  };
}

export function stackOf(
  entries: readonly { readonly harness: Harness; readonly label: string }[],
  resolveModel: ResolveHarnessModel = resolveCoreModel,
): HarnessStack {
  const resolved: { readonly definition: HarnessDefinition; readonly label: string }[] = [];
  let naked = false;
  let activeStages = 0;
  const visit = (layers: readonly HarnessDefinition[], label: string): boolean => {
    for (const definition of layers) {
      const stages = stagesOf(definition);
      if (stages !== 0) {
        resolved.push({ definition, label });
        activeStages |= stages;
      }
      if (definition.use !== undefined) {
        for (const child of definition.use) {
          if (visit(child.layers, label)) return true;
        }
      }
      if (definition.extends === false) {
        naked = true;
        return true;
      }
    }
    return false;
  };
  for (const { harness, label } of entries) {
    if (visit(harness.layers, label)) break;
  }
  return {
    activeStages,
    layers: resolved.map(({ definition, label }, i) =>
      publicLayer(definition, label, resolved.length - 1 - i, resolveModel),
    ),
    naked,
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

export function runStage<TCtx, TResult>(
  stack: HarnessStack,
  stage: HarnessStage,
  makeCtx: () => TCtx,
  bottom: () => Promise<TResult>,
): Promise<TResult> {
  if (!hasStage(stack, stage)) return bottom();
  let ctx: TCtx | undefined;
  return runOnion(
    stack.layers.flatMap(({ definition }) =>
      typeof definition?.[stage] === "function"
        ? [definition[stage] as (c: TCtx, b: () => Promise<TResult>) => TResult | Promise<TResult>]
        : [],
    ),
    undefined,
    (fn, _, below) => fn((ctx ??= makeCtx()), () => below()),
    bottom,
  );
}

type CallRequestBase = Pick<HarnessCallRequest, "instructions" | "messages">;

export interface CallRequestTransition {
  readonly prev: CallRequestBase;
  readonly next: CallRequestBase;
}

function rebaseItems<T>(
  current: readonly T[] | undefined,
  prev: readonly T[] | undefined,
  next: readonly T[] | undefined,
  keepReplaced: boolean,
): readonly T[] | undefined {
  if (current === undefined || current === prev) return next;
  if (
    prev !== undefined &&
    next !== undefined &&
    current.length >= prev.length &&
    prev.every((item, index) => current[index] === item)
  ) {
    return current.length === prev.length ? next : [...next, ...current.slice(prev.length)];
  }
  return keepReplaced ? current : next;
}

export function rebaseCallRequest(
  request: HarnessCallRequest,
  prev: CallRequestBase,
  next: CallRequestBase,
): HarnessCallRequest {
  return {
    ...request,
    instructions: rebaseItems(request.instructions, prev.instructions, next.instructions, true),
    messages: rebaseItems(request.messages, prev.messages, next.messages, false),
  };
}

export const runCallStage = <TResult>(
  stack: HarnessStack,
  baseCtx: HarnessCallContext,
  bottom: (request: HarnessCallRequest) => Promise<TResult>,
  options?: {
    readonly bindCompact?: (
      refresh: (transition: CallRequestTransition) => void,
    ) => HarnessCallContext["compact"];
  },
): Promise<TResult> => {
  if (!hasStage(stack, "call")) return bottom(baseCtx.request);
  const callLayers = stack.layers.flatMap(({ definition }) =>
    definition?.call !== undefined ? [definition.call] : [],
  );
  if (callLayers.length === 0) return bottom(baseCtx.request);
  let phase: "ready" | "running" | "succeeded" = "ready";
  const refreshes: CallRequestTransition[] = [];
  const compact =
    options?.bindCompact?.((transition) => {
      refreshes.push(transition);
    }) ?? baseCtx.compact;
  const overrideModel = (
    override: HarnessCallRequest["model"],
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
  const makeCtx = (request: HarnessCallRequest): HarnessCallContext =>
    Object.create(baseCtx, {
      compact: { enumerable: true, value: compact },
      model: { enumerable: true, value: overrideModel(request.model, baseCtx.model) },
      request: { enumerable: true, value: request },
    }) as HarnessCallContext;
  const fresh = (stateEpoch: number, request: HarnessCallRequest) => {
    let current = request;
    for (let i = stateEpoch; i < refreshes.length; i += 1) {
      current = rebaseCallRequest(current, refreshes[i]!.prev, refreshes[i]!.next);
    }
    return current;
  };
  return runOnion(
    callLayers,
    { epoch: 0, request: baseCtx.request },
    (call, state, below) => {
      const current = fresh(state.epoch, state.request);
      const entryEpoch = refreshes.length;
      return call(makeCtx(current), (ov) => {
        const base = fresh(entryEpoch, current);
        const nextEpoch = refreshes.length;
        const merged =
          ov === undefined
            ? base
            : {
                ...base,
                ...ov,
                ...(ov.instructions !== undefined &&
                  nextEpoch > entryEpoch && {
                    instructions: fresh(entryEpoch, { instructions: ov.instructions }).instructions,
                  }),
                ...(ov.messages !== undefined &&
                  nextEpoch > entryEpoch && {
                    messages: fresh(entryEpoch, { messages: ov.messages }).messages,
                  }),
              };
        return below({ epoch: nextEpoch, request: merged });
      });
    },
    async ({ epoch: stateEpoch, request }) => {
      if (phase !== "ready") {
        throw new Error(
          'Harness "call" cannot invoke below() during or after a successful model attempt.',
        );
      }
      phase = "running";
      try {
        const result = await bottom(fresh(stateEpoch, request));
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

export function harnessStepDraft(stack: HarnessStack, input: RunInput): HarnessStepDraft {
  if (input.container instanceof ContextContainer) invalidateHarnessCaches(input.container, stack);
  const resolvedModel = modelSnapshotOf(currentModel(input.container));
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

export async function stepCatalog(step: StepSource): Promise<StepCatalog> {
  const table = await (await stepDraft(step)).tools();
  if (table.catalog !== undefined) return table.catalog;
  const subagent = step.session.rootSessionId !== undefined;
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
  renderSystem(await (draft ?? (await stepDraft(step))).system());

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
  context: NonNullable<HarnessDefinition["context"]>,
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
        const produced = await context(
          ctx,
          once(async () =>
            (await loadBelow()).filter((e) => e.turnId === turnId).map((e) => e.message),
          ),
        );
        const json = parseJsonValue(
          JSON.parse(
            JSON.stringify(produced, (_k, v: unknown) =>
              v instanceof Uint8Array
                ? bytesToBase64(v)
                : v instanceof ArrayBuffer
                  ? bytesToBase64(new Uint8Array(v))
                  : v instanceof URL
                    ? v.href
                    : v,
            ),
          ),
        ) as readonly JsonValue[];
        retained = [...retained, { messages: json, turnId }];
        dirty = true;
      } catch (error) {
        log.error(`Harness context "${label}" failed; the turn fails.`, {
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
      list.map((value) => {
        const m = value as ModelMessage;
        return {
          message:
            m.role !== "user" || isUserModelMessage(m)
              ? (m as HarnessModelMessage)
              : createFrameworkUserMessage("context.instruction", m.content),
          turnId: t,
        };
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
  const cache = purpose === "turn" ? (run.container.get(ModelCacheKey) ?? {}) : undefined;
  const existing = cache?.[id];
  if (purpose === "turn" && run.mode === "read") {
    if (existing?.reference == null) return await loadBelow();
    if (existing.live !== true) return { reference: existing.reference };
    const entries = liveModels.get(sessionId);
    const live = entries?.get(id);
    if (entries !== undefined && live !== undefined) {
      touchLiveSession(liveModels, sessionId, entries);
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
    const chosen = await model(
      { ...observerCtxFor(run), purpose, ...(turnModel !== undefined && { turnModel }) },
      belowResult,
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
      if (live === undefined) liveModels.get(sessionId)?.delete(id);
      else {
        const entries = liveModels.get(sessionId) ?? new Map<string, ModelChoice>();
        touchLiveSession(liveModels, sessionId, entries);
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
