import type { ModelMessage } from "ai";

import type { Approval } from "#approval/definition.js";
import { ContextContainer, contextStorage, hasNativeAsyncContext } from "#context/container.js";
import type { ContextAccessor, ContextReader } from "#context/key.js";
import type { HistoryState } from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { runInReadOnlyState, runOutsideReadOnlyState } from "#context/read-only-state.js";
import { finalizeToolTable, stepCatalogFromTable } from "#definitions/harness/catalog.js";
import * as HC from "#definitions/harness/context.js";
import {
  chooseModel,
  currentModel,
  invalidateHarnessCaches,
  modelSnapshotOf,
  type ModelChoice,
  type ResolveHarnessModel,
} from "#definitions/harness/model-stage.js";
import { announce } from "#definitions/messages.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { HitlExecutionHandlers } from "#execution/core/hitl-handlers.js";
import type { HarnessSession } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
import { toErrorMessage } from "#shared/errors.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import * as HD from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import type { CatalogChannel, CatalogSkill, Route, StepCatalog } from "#shared/step-catalog.js";
import { validateHarnessRequest } from "#shared/validate-harness-request.js";
import type { WebSearchToolDefinition } from "#shared/web-search.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolModelOutput } from "#tools/model-output.js";

export {
  mergeProviderOptionsShallow,
  rebaseCallRequest,
  runCallStage,
  type CallAttemptMeta,
  type CallAttemptRequest,
  type CallOverrideKey,
  type CallRequestTransition,
  type ResolvedCallTarget,
} from "#definitions/harness/call-stage.js";
export {
  buildCoreStepCatalog,
  buildToolDirectory,
  finalizeToolTable,
  matchesDirectoryFilter,
  stepCatalogFromTable,
  type CoreStepCatalogHooks,
} from "#definitions/harness/catalog.js";
export {
  chooseModel,
  ChosenModelKey,
  currentModel,
  deleteLiveSessionKeys,
  DynamicModelSelectionError,
  effectiveModelId,
  forgetHarnessLive,
  givenModel,
  invalidateHarnessCaches,
  isDynamicModelSelectionError,
  liveSessionKeyOf,
  modelSnapshotOf,
  touchLiveSession,
  type ModelChoice,
  type ResolvedModelChoice,
  type ResolveHarnessModel,
} from "#definitions/harness/model-stage.js";
export { DefinitionFailedError };

const log = /*#__PURE__*/ createLogger("harness.step");
const blockingFailures = new WeakMap<object, unknown>();

export function once<T>(fn: () => T | Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= Promise.resolve().then(fn));
}

export interface LazyToolSource {
  readonly namespaces: readonly HD.ToolDirectoryNamespace[];
  describe(name: string): Promise<HD.ToolDirectoryEntry | undefined>;
  get?(name: string): HarnessToolDefinition | undefined;
  list(filter?: HD.ToolDirectoryFilter): Promise<readonly HD.ToolDirectoryEntry[]>;
  narrow?(excluded: ReadonlySet<string>): LazyToolSource;
  resolve(name: string): Promise<ToolEntry | undefined>;
}

export type ToolEntry = {
  readonly announcements?: Readonly<Record<string, Announcement>>;
  readonly definition: HarnessToolDefinition;
  readonly route?: Route;
  readonly source?: string;
};

export type ToolTable = {
  readonly agentApproval?: Approval;
  readonly buildCatalog?: (table: ToolTable) => StepCatalog;
  readonly catalog?: StepCatalog;
  readonly channels?: readonly CatalogChannel[];
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly entries: ReadonlyMap<string, ToolEntry>;
  readonly excludedTools?: ReadonlySet<string>;
  readonly lazySource?: LazyToolSource;
  readonly skills: ReadonlyMap<string, CatalogSkill>;
};

export const EMPTY_TOOLS: ToolTable = { connections: [], entries: new Map(), skills: new Map() };
export type AnchoredEntry = { readonly message: HarnessModelMessage; readonly turnId: string };
export type Section = {
  readonly cacheControl?: true;
  readonly key: string;
  readonly order: number;
  readonly part: "base" | "own";
  readonly staticPrefix?: true;
  readonly text: string;
};
export const SECTION_ORDER = {
  approvals: 300,
  dynamicInstructions: 100,
  instructions: 10,
  skills: 40,
  workspace: 20,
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
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> & {
    readonly state?: HarnessSession["state"];
  };
  readonly view?: () => SessionView;
};
export type StepSource = {
  readonly config: { readonly abortSignal?: AbortSignal; readonly harness: HarnessStack };
  readonly ctx: ContextAccessor;
  readonly endsTurn?: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: StepInfo["session"] & { readonly history?: readonly ModelMessage[] };
  readonly view?: () => SessionView;
};
export type ValueRun = {
  readonly abortSignal?: AbortSignal;
  readonly conversation: readonly ModelMessage[];
};
export type CallInput = {
  readonly currentInput: ReadonlySet<HarnessModelMessage>;
  readonly historyState: HistoryState;
  readonly record: readonly HarnessModelMessage[];
};
export type CallRecord = {
  readonly historyState: HistoryState;
  readonly record: readonly HarnessModelMessage[];
};
export type ModelRequestWhere = {
  readonly purpose: "compaction" | "turn";
  readonly turnLiveModel?: RuntimeModel;
  readonly turnModel?: RuntimeModelReference;
};
export type StepWhere = {
  readonly call?: CallInput;
  readonly history?: readonly ModelMessage[];
  readonly metadataOnly?: true;
  readonly model?: ModelRequestWhere;
  readonly signal?: AbortSignal;
  readonly step?: StepInfo;
};
export type HarnessStepDraft = {
  readonly announcements: () => Promise<Readonly<Record<string, Announcement>>>;
  readonly system: () => Promise<readonly Section[]>;
  readonly tools: () => Promise<ToolTable>;
  readonly turnContext: () => Promise<readonly EveModelMessage[]>;
};
export type InternalLayerRun = {
  readonly container: ContextReader;
  readonly mode: "evaluate" | "read";
  readonly model: HD.HarnessModelSnapshot | undefined;
  readonly system: readonly Section[];
  readonly tools: ToolTable;
  readonly where: StepWhere;
};
type Resolver<T> = (run: InternalLayerRun, below: () => Promise<T>) => Promise<T> | T;

export type HarnessLayer = {
  readonly compiledHook?: true;
  readonly definition?: HD.HarnessDefinition;
  readonly id?: string;
  readonly install?: (ctx: ContextContainer) => Promise<void> | void;
  readonly label: string;
  readonly prepareAnnouncements?: (run: InternalLayerRun) => Promise<unknown>;
  readonly prepareSystem?: (run: InternalLayerRun) => Promise<unknown>;
  readonly prepareTools?: (run: InternalLayerRun) => Promise<unknown>;
  readonly resolveAnnouncements?: Resolver<Readonly<Record<string, Announcement>>>;
  readonly resolveHarnessModel?: ResolveHarnessModel;
  readonly resolveMessages?: Resolver<readonly AnchoredEntry[]>;
  readonly resolveModel?: Resolver<ModelChoice | undefined>;
  readonly resolveSystem?: Resolver<readonly Section[]>;
  readonly resolveTools?: Resolver<ToolTable>;
  readonly resolveTurnContext?: Resolver<readonly EveModelMessage[]>;
  readonly staticTools?: ReadonlyMap<string, ToolEntry>;
};
export type HarnessStack = {
  readonly activeStages: number;
  readonly hitl?: HitlExecutionHandlers;
  readonly layers: readonly HarnessLayer[];
  readonly naked: boolean;
};
export const EMPTY_STACK: HarnessStack = { activeStages: 0, layers: [], naked: false };

export const observerCtxFor = (run: InternalLayerRun): HD.HarnessObserverContext => {
  const s = run.where.step;
  const base = HC.harnessObserverContext(run.container, {
    finalReplyOnly: s?.finalReplyOnly,
    history: run.where.history ?? run.where.call?.record ?? [],
    outputSchema: s?.session.outputSchema,
    session: s?.session,
    view: s?.view?.().projection.view,
  });
  return run.where.signal !== undefined ? { ...base, abortSignal: run.where.signal } : base;
};

const instructionsCtxFor = (run: InternalLayerRun): HD.HarnessInstructionsContext => ({
  ...observerCtxFor(run),
  model: run.model,
  tools: HC.toPublicTools(run.tools, run.where.step?.session.rootSessionId !== undefined),
});

const ctxFor = (run: InternalLayerRun): HD.HarnessContext => ({
  ...observerCtxFor(run),
  instructions: HC.partsOf(run.system),
  model: run.model,
  tools: HC.toPublicTools(run.tools, run.where.step?.session.rootSessionId !== undefined),
});

function publicLayer(
  definition: HD.HarnessDefinition,
  label: string,
  index: number,
  resolveModel?: ResolveHarnessModel,
): HarnessLayer {
  const staticTools =
    definition.tools === undefined
      ? undefined
      : new Map<string, ToolEntry>(
          Object.entries(definition.tools).flatMap(([name, def]) => {
            if (def === undefined) return [];
            const reg = registrationOf(def as object);
            return [
              [
                name,
                definedFields<ToolEntry>({
                  definition: HC.coreToolDefinition(
                    name,
                    def as ToolDefinition<any, any> | WebSearchToolDefinition,
                  ),
                  route: reg?.kind === "route" ? reg.route : undefined,
                  source: label,
                }),
              ] as const,
            ];
          }),
        );
  return definedFields<HarnessLayer>({
    definition,
    id: `harness:${label}:${index}`,
    label,
    resolveHarnessModel: resolveModel,
    staticTools,
  });
}

function publicToolsResolver(layer: HarnessLayer): Resolver<ToolTable> | undefined {
  const provided = layer.staticTools;
  const selectTools = layer.definition?.selectTools;
  if (provided === undefined && selectTools === undefined) return undefined;
  const { label } = layer;
  return async (run, below) => {
    if (selectTools === undefined) return HC.mergeProvidedTools(await below(), provided!, label);
    let lower: ToolTable | undefined;
    const resolvedLazy = new Map<string, ToolEntry>();
    const load = once(async () =>
      runOutsideReadOnlyState(async () => {
        const base = await below();
        return (lower = provided ? HC.mergeProvidedTools(base, provided, label) : base);
      }),
    );
    const isSubagent = run.where.step?.session.rootSessionId !== undefined;
    const toolsCtx: HD.HarnessToolsContext = {
      ...observerCtxFor(run),
      isSubagent,
      listLazy: async (filter) =>
        (await runOutsideReadOnlyState(async () => (await load()).lazySource?.list(filter))) ?? [],
      model: run.model,
      get namespaces() {
        return (lower ?? run.tools).lazySource?.namespaces ?? [];
      },
      resolveLazy: async (name) => {
        const table = await load();
        const existing = table.entries.get(name) ?? resolvedLazy.get(name);
        if (existing) return HC.toPublicTool(name, existing);
        const entry = await runOutsideReadOnlyState(() => table.lazySource?.resolve(name));
        if (!entry) return undefined;
        resolvedLazy.set(name, entry);
        return HC.toPublicTool(name, entry);
      },
    };
    const chosen = await runInReadOnlyState(
      () =>
        selectTools(
          toolsCtx,
          once(async () => HC.toPublicTools(await load(), isSubagent)),
        ),
      "selectTools",
    );
    return HC.fromPublicTools(lower ?? EMPTY_TOOLS, chosen, label, resolvedLazy);
  };
}

export const resolveLayerTools = (
  layer: HarnessLayer,
  run: InternalLayerRun,
  below: () => Promise<ToolTable>,
): Promise<ToolTable> | ToolTable =>
  (layer.resolveTools ?? publicToolsResolver(layer))?.(run, below) ?? below();

function publicSystemResolver(layer: HarnessLayer): Resolver<readonly Section[]> | undefined {
  const instructions = layer.definition?.instructions;
  if (instructions === undefined) return undefined;
  const { label } = layer;
  return async (run, below) => {
    if (typeof instructions !== "function") {
      const blocks = HD.normalizeInstructionsInput(instructions, label);
      const lower = await below();
      return blocks.length
        ? [
            ...lower,
            ...blocks.map((b, i) =>
              section(
                label,
                b.text,
                definedFields({
                  cacheControl: b.cacheControl === true ? true : undefined,
                  order: SECTION_ORDER.dynamicInstructions + 1 + i,
                }),
              ),
            ),
          ]
        : lower;
    }
    let lower: readonly Section[] | undefined;
    const load = once(async () => (lower = await runOutsideReadOnlyState(() => below())));
    const parts = await runInReadOnlyState(
      () =>
        instructions(
          instructionsCtxFor(run),
          once(async () => HC.partsOf(await load())),
        ),
      "instructions",
    );
    return HC.sectionsOf(lower ?? [], parts, label);
  };
}

function layerStageResolver<T>(
  layer: HarnessLayer,
  stage: "Tools" | "System" | "TurnContext" | "Announcements",
): Resolver<T> | undefined {
  if (stage === "TurnContext") {
    const turnContext: Resolver<any> | undefined =
      typeof layer.definition?.turnContext === "function"
        ? (run, below) => layerTurnContext(layer.label, run, layer.definition!.turnContext!, below)
        : undefined;
    return turnContext;
  }
  const direct = layer[`resolve${stage}`] as Resolver<T> | undefined;
  if (direct !== undefined) return direct;
  const fallback: Resolver<any> | undefined =
    stage === "Tools"
      ? publicToolsResolver(layer)
      : stage === "System"
        ? publicSystemResolver(layer)
        : undefined;
  return fallback;
}

export function stackOf(
  entries: readonly {
    readonly harness: HD.Harness;
    readonly implicit?: true;
    readonly label: string;
  }[],
  resolveModel?: ResolveHarnessModel,
  options?: { readonly replaceDefaults?: boolean },
): HarnessStack {
  const replaceDefaults = options?.replaceDefaults === true;
  const resolved: { readonly definition: HD.HarnessDefinition; readonly label: string }[] = [];
  let activeStages = 0;
  for (const { harness, implicit, label } of entries) {
    if (implicit === true && replaceDefaults) continue;
    HD.visitHarnessLayers(harness.layers, (definition) => {
      const stages = HD.stagesOf(definition);
      if (stages !== 0) {
        resolved.push({ definition, label });
        activeStages |= stages;
      }
    });
  }
  return {
    activeStages,
    layers: resolved.map(({ definition, label }, i) =>
      publicLayer(definition, label, resolved.length - 1 - i, resolveModel),
    ),
    naked: replaceDefaults,
  };
}

export const hasStage = (stack: HarnessStack, stage: HD.InternalHarnessStage): boolean =>
  (stack.activeStages & HD.HARNESS_STAGE[stage]) !== 0;

export async function runHarnessObservers(
  ctx: ContextReader,
  stack: HarnessStack,
  events: readonly SessionEvent[],
  history: readonly ModelMessage[] = [],
): Promise<void> {
  if (!events.length || !hasStage(stack, "on")) return;
  const layers = stack.layers.filter((l) => l.definition?.on !== undefined && !l.compiledHook);
  if (!layers.length) return;
  let observerContext: HD.HarnessObserverContext | undefined;
  await runInReadOnlyState(async () => {
    for (const layer of layers.toReversed()) {
      const handlers = layer.definition!.on as Readonly<Record<string, unknown>>;
      for (const event of events) {
        const handler = handlers[event.type];
        if (typeof handler !== "function") continue;
        try {
          await handler(event, (observerContext ??= HC.harnessObserverContext(ctx, { history })));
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
): Promise<TResult> => {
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
  return runAt(0, initial);
};

export const recordBlockingFailure = (ctx: object, error: unknown): void => {
  if (!blockingFailures.has(ctx)) blockingFailures.set(ctx, error);
};
export const takeBlockingFailure = (ctx: object): unknown => {
  const failure = blockingFailures.get(ctx);
  blockingFailures.delete(ctx);
  return failure;
};

function stageEntries<K extends "request" | "steerWork" | "toolResult">(
  stack: HarnessStack,
  stage: K,
): { readonly fn: NonNullable<HD.HarnessDefinition[K]>; readonly label: string }[] {
  if (!hasStage(stack, stage)) return [];
  return stack.layers.flatMap((layer) => {
    const fn = layer.definition?.[stage];
    return typeof fn === "function" ? [{ fn, label: layer.label }] : [];
  });
}

export const hasSteerWorkStage = (stack: HarnessStack | undefined): boolean =>
  stack !== undefined && hasStage(stack, "steerWork");

export const hasInteractionOpenStage = (stack: HarnessStack | undefined): boolean =>
  stack !== undefined && hasStage(stack, "interactionOpen");

export const hasInteractionRespondStage = (stack: HarnessStack | undefined): boolean =>
  stack !== undefined && hasStage(stack, "interactionRespond");

const ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function openStageError(label: string | undefined, detail: string): Error {
  return new Error(`Harness interaction.open${label === undefined ? "" : ` "${label}"`} ${detail}`);
}

function assertInteractionOpening(
  opening: unknown,
  label?: string,
): asserts opening is HD.HarnessInteractionOpening {
  if (
    opening == null ||
    typeof opening !== "object" ||
    !("request" in opening) ||
    opening.request == null ||
    typeof opening.request !== "object"
  ) {
    throw openStageError(label, "must return { request }.");
  }
}

export function finalizeInteractionOpening(
  opening: HD.HarnessInteractionOpening,
  nowMs: number,
  label?: string,
): InteractionRequest {
  assertInteractionOpening(opening, label);
  const { request } = opening;
  if (typeof request.prompt !== "string" || typeof request.kind !== "string") {
    throw openStageError(label, "returned an invalid InteractionRequest.");
  }
  const data = opening.data !== undefined ? opening.data : request.data;
  const acceptsTypedAnswers =
    opening.acceptsTypedAnswers !== undefined
      ? opening.acceptsTypedAnswers
      : request.acceptsTypedAnswers;
  if (acceptsTypedAnswers !== undefined && typeof acceptsTypedAnswers !== "boolean") {
    throw openStageError(label, "acceptsTypedAnswers must be a boolean.");
  }
  const rawExpiresAt = opening.expiresAt !== undefined ? opening.expiresAt : request.expiresAt;
  let expiresAt: string | undefined;
  if (rawExpiresAt !== undefined) {
    let deadlineMs =
      typeof rawExpiresAt === "string" && ISO_8601_TIMESTAMP_RE.test(rawExpiresAt)
        ? Date.parse(rawExpiresAt)
        : Number.NaN;
    if (!Number.isFinite(deadlineMs)) {
      throw openStageError(label, `received invalid ISO-8601 expiresAt: ${String(rawExpiresAt)}.`);
    }
    let clamped = false;
    const signInMs =
      request.signIn?.expiresAt === undefined ? Number.NaN : Date.parse(request.signIn.expiresAt);
    if (Number.isFinite(signInMs) && signInMs > nowMs && signInMs < deadlineMs) {
      deadlineMs = signInMs;
      clamped = true;
    }
    expiresAt = clamped ? new Date(deadlineMs).toISOString() : rawExpiresAt;
  }
  return {
    ...request,
    ...(data !== undefined && { data }),
    ...(expiresAt !== undefined && { expiresAt }),
    ...(acceptsTypedAnswers !== undefined && { acceptsTypedAnswers }),
  };
}

function interactionLayers<K extends keyof HD.HarnessInteractionStage>(
  stack: HarnessStack,
  stage: "interactionOpen" | "interactionRespond",
  key: K,
): { readonly fn: NonNullable<HD.HarnessInteractionStage[K]>; readonly label: string }[] {
  if (!hasStage(stack, stage)) return [];
  return stack.layers.flatMap((layer) => {
    const fn = layer.definition?.interaction?.[key];
    return typeof fn === "function"
      ? [{ fn: fn as NonNullable<HD.HarnessInteractionStage[K]>, label: layer.label }]
      : [];
  });
}

export async function runInteractionOpenStage(
  stack: HarnessStack,
  makeCtx: () => HD.HarnessInteractionOpenContext,
  initial: InteractionRequest,
  nowMs: number,
): Promise<InteractionRequest> {
  const layers = interactionLayers(stack, "interactionOpen", "open");
  if (layers.length === 0) {
    return initial.expiresAt === undefined
      ? initial
      : finalizeInteractionOpening({ request: initial }, nowMs);
  }
  let ctx: HD.HarnessInteractionOpenContext | undefined;
  const opening = await runOnion<(typeof layers)[number], undefined, HD.HarnessInteractionOpening>(
    layers,
    undefined,
    async ({ fn, label }, _, below) => {
      const next = await runInReadOnlyState(
        () => fn((ctx ??= makeCtx()), () => below()),
        "interaction.open",
      );
      assertInteractionOpening(next, label);
      return next;
    },
    (): HD.HarnessInteractionOpening => ({
      request: initial,
      ...(initial.data !== undefined && { data: initial.data }),
      ...(initial.expiresAt !== undefined && { expiresAt: initial.expiresAt }),
      ...(initial.acceptsTypedAnswers !== undefined && {
        acceptsTypedAnswers: initial.acceptsTypedAnswers,
      }),
    }),
  );
  return finalizeInteractionOpening(opening, nowMs, layers[0]?.label);
}

function validateRespondDecision(
  decision: unknown,
  label: string,
): HD.HarnessInteractionRespondDecision {
  if (decision !== null && typeof decision === "object") {
    const candidate = decision as { readonly status?: unknown; readonly reason?: unknown };
    if (candidate.status === "allowed") return { status: "allowed" };
    if (candidate.status === "rejected" && typeof candidate.reason === "string") {
      return { reason: candidate.reason, status: "rejected" };
    }
  }
  throw new Error(
    `Harness interaction.respond "${label}" must return { status: "allowed" } or { status: "rejected", reason }.`,
  );
}

export async function runInteractionRespondStage(
  stack: HarnessStack,
  makeCtx: () => HD.HarnessInteractionRespondContext,
  coreDecision: HD.HarnessInteractionRespondDecision,
): Promise<HD.HarnessInteractionRespondDecision> {
  const layers = interactionLayers(stack, "interactionRespond", "respond");
  if (layers.length === 0) return coreDecision;
  let ctx: HD.HarnessInteractionRespondContext | undefined;
  return await runOnion<(typeof layers)[number], undefined, HD.HarnessInteractionRespondDecision>(
    layers,
    undefined,
    async ({ fn, label }, _, below) => {
      let belowDecision: HD.HarnessInteractionRespondDecision | undefined;
      const guardedBelow = async (): Promise<HD.HarnessInteractionRespondDecision> => {
        belowDecision = await below();
        return belowDecision;
      };
      const next = validateRespondDecision(
        await runInReadOnlyState(
          () => fn((ctx ??= makeCtx()), guardedBelow),
          "interaction.respond",
        ),
        label,
      );
      if (next.status === "rejected") return next;
      const lower = belowDecision ?? (await below());
      return lower.status === "rejected" ? lower : next;
    },
    (): HD.HarnessInteractionRespondDecision => coreDecision,
  );
}

export function evaluateSteerWork(
  stack: HarnessStack,
  ctx: HD.HarnessSteerWorkContext,
  defaultAction: "keep" | "cancel",
): Promise<HD.SteerWorkDecision> {
  const layers = stageEntries(stack, "steerWork");
  if (layers.length === 0) return Promise.resolve(defaultAction);
  return runOnion(
    layers,
    undefined,
    ({ fn }, _, below) => runInReadOnlyState(() => fn(ctx, below), "steerWork"),
    (): HD.SteerWorkDecision => defaultAction,
  );
}

export function runRequestStage(
  stack: HarnessStack,
  makeCtx: () => HD.HarnessRequestContext,
  bottom: () => Promise<HD.HarnessRequest>,
): Promise<HD.HarnessRequest> {
  const layers = stageEntries(stack, "request");
  if (!layers.length) return bottom();
  let ctx: HD.HarnessRequestContext | undefined;
  return runOnion(
    layers,
    undefined,
    async ({ fn, label }, _, below) =>
      validateHarnessRequest(
        await runInReadOnlyState(() => fn((ctx ??= makeCtx()), below), "request"),
        label,
      ),
    bottom,
  );
}

export interface ProjectToolOutputResult {
  readonly inlineFileStorage: "inline" | "sandbox";
  readonly output: ToolModelOutput;
}

export async function runProjectToolOutput(
  stack: HarnessStack,
  makeCtx: (storage: HD.ToolOutputFileStorageControl) => HD.HarnessToolResultContext,
  initial: ToolModelOutput,
): Promise<ProjectToolOutputResult> {
  let inlineFileStorage: "inline" | "sandbox" = "inline";
  const layers = stageEntries(stack, "toolResult");
  if (!layers.length) return { inlineFileStorage, output: initial };
  const storage: HD.ToolOutputFileStorageControl = {
    setInlineFileStorage(mode) {
      if (mode !== "sandbox" && mode !== "inline") {
        throw new Error(`Invalid inlineFileStorage mode: ${String(mode)}.`);
      }
      inlineFileStorage = mode;
    },
  };
  let ctx: HD.HarnessToolResultContext | undefined;
  const output = await runOnion(
    layers,
    undefined,
    async ({ fn, label }, _, below) => {
      const next = await fn((ctx ??= makeCtx(storage)), () => below());
      if (next === null || typeof next !== "object") {
        throw new Error(`Harness toolResult "${label}" must return a ToolModelOutput.`);
      }
      return next;
    },
    () => initial,
  );
  return { inlineFileStorage, output };
}

type RunInput = Pick<InternalLayerRun, "container" | "mode" | "where">;

const makeWhere = (
  step: StepSource,
  extra: { readonly call?: CallInput; readonly metadataOnly?: true; readonly run?: ValueRun } = {},
): StepWhere => ({
  call: extra.call,
  history: extra.run?.conversation ?? extra.call?.record ?? step.session.history,
  metadataOnly: extra.metadataOnly,
  signal: extra.run?.abortSignal ?? step.config.abortSignal,
  step: {
    endsTurn: step.endsTurn ?? false,
    finalReplyOnly: step.finalReplyOnly,
    session: step.session,
    view: step.view ? () => step.view!() : undefined,
  },
});

export function harnessStepDraft(
  stack: HarnessStack,
  input: RunInput & { readonly model?: HD.HarnessModelSnapshot },
): HarnessStepDraft {
  const isCtx = input.container instanceof ContextContainer;
  if (isCtx) invalidateHarnessCaches(input.container, stack);
  const withCtx = <T>(fn: () => T): T =>
    isCtx ? contextStorage.run(input.container as ContextContainer, fn) : fn();
  const resolvedModel = input.model ?? modelSnapshotOf(currentModel(input.container));
  const runStage = <T>(
    empty: T,
    stage: "Tools" | "System" | "TurnContext" | "Announcements",
    makeRun: () => Promise<InternalLayerRun>,
  ): (() => Promise<T>) =>
    once(() =>
      withCtx(async () => {
        const resolved = await makeRun();
        const prepareKey = stage === "TurnContext" ? undefined : (`prepare${stage}` as const);
        const stageLayers = stack.layers.flatMap((layer) => {
          const fn = layerStageResolver<T>(layer, stage);
          return fn === undefined
            ? []
            : [{ fn, layer, prepare: prepareKey === undefined ? undefined : layer[prepareKey] }];
        });
        let batchedUntil = 0;
        return runOnion<(typeof stageLayers)[number], undefined, T>(
          stageLayers,
          undefined,
          async ({ fn, prepare }, _, below, index) => {
            if (!hasNativeAsyncContext || prepare === undefined || index < batchedUntil) {
              return await fn(resolved, () => below());
            }
            let end = index;
            while (end < stageLayers.length && stageLayers[end]!.layer.definition === undefined) {
              end += 1;
            }
            batchedUntil = end;
            const pending: Promise<unknown>[] = [];
            for (let j = end - 1; j >= index; j -= 1) {
              const sibling = stageLayers[j]!.prepare;
              if (sibling !== undefined) {
                pending.push(
                  Promise.resolve()
                    .then(() => sibling(resolved))
                    .catch(() => {}),
                );
              }
            }
            try {
              return await fn(resolved, () => below());
            } finally {
              await Promise.all(pending);
            }
          },
          () => empty,
        );
      }),
    );
  const baseRun = (tools: ToolTable, system: readonly Section[]): InternalLayerRun => ({
    ...input,
    model: resolvedModel,
    system,
    tools,
  });
  const outputSchema = input.where.step?.session.outputSchema;
  const baseTools: ToolTable =
    outputSchema === undefined
      ? EMPTY_TOOLS
      : {
          ...EMPTY_TOOLS,
          entries: new Map([
            [
              REPLY_TOOL_NAME,
              {
                definition: HC.coreToolDefinition(
                  REPLY_TOOL_NAME,
                  HC.structuredReplyTool(outputSchema, {
                    framework: true,
                    session: input.where.step?.session,
                  }),
                ),
                source: "eve.output-schema",
              },
            ],
          ]),
        };
  const runTools = runStage<ToolTable>(baseTools, "Tools", async () => baseRun(baseTools, []));
  const loadTools = once(async () => {
    let resolved = await runTools();
    if (outputSchema !== undefined) {
      const missing = !resolved.entries.has(REPLY_TOOL_NAME);
      const excluded = resolved.excludedTools?.has(REPLY_TOOL_NAME) === true;
      if (missing || excluded) {
        const nextEx = excluded ? new Set(resolved.excludedTools) : undefined;
        nextEx?.delete(REPLY_TOOL_NAME);
        resolved = {
          ...resolved,
          catalog: undefined,
          entries: missing
            ? new Map([
                ...resolved.entries,
                [REPLY_TOOL_NAME, baseTools.entries.get(REPLY_TOOL_NAME)!],
              ])
            : resolved.entries,
          excludedTools: nextEx ? (nextEx.size > 0 ? nextEx : undefined) : resolved.excludedTools,
        };
      }
    }
    return withCtx(() =>
      finalizeToolTable(resolved, input.where.step?.session.rootSessionId !== undefined),
    );
  });
  const loadSystem = runStage<readonly Section[]>([], "System", async () =>
    baseRun(await loadTools(), []),
  );
  return {
    announcements: runStage<Readonly<Record<string, Announcement>>>({}, "Announcements", async () =>
      baseRun(await loadTools(), []),
    ),
    system: loadSystem,
    tools: loadTools,
    turnContext: runStage<readonly EveModelMessage[]>([], "TurnContext", async () =>
      baseRun(await loadTools(), await loadSystem()),
    ),
  };
}

export async function resolveStep(
  step: StepSource,
  options?: {
    readonly call?: CallInput;
    readonly evaluate?: ValueRun;
    readonly evaluateTurnContext?: boolean;
    readonly keepModel?: boolean;
    readonly metadataOnly?: true;
    readonly model?: HD.HarnessModelSnapshot;
  },
): Promise<{ readonly draft: HarnessStepDraft; readonly turnContext: readonly EveModelMessage[] }> {
  const container = step.ctx as ContextContainer;
  const stack = step.config.harness;
  const mode = options?.evaluate ? ("evaluate" as const) : ("read" as const);
  const input: RunInput = {
    container,
    mode,
    where: makeWhere(step, {
      call: options?.call,
      metadataOnly: options?.metadataOnly,
      run: options?.evaluate,
    }),
  };
  if (mode === "evaluate" && options?.keepModel !== true)
    await chooseModel(stack, container, input);
  const draft = harnessStepDraft(stack, definedFields({ ...input, model: options?.model }));
  if (mode !== "evaluate") return { draft, turnContext: [] };
  await draft.tools();
  const withTurnContext = options?.evaluateTurnContext !== false;
  const stages = [
    draft.system,
    draft.announcements,
    ...(withTurnContext ? [draft.turnContext] : []),
  ];
  if (!hasNativeAsyncContext) {
    for (const s of stages) await s();
  } else {
    for (const r of await Promise.allSettled(stages.map((s) => s()))) {
      if (r.status === "rejected") throw r.reason;
    }
  }
  return { draft, turnContext: withTurnContext ? await draft.turnContext() : [] };
}

const runStepModel = (step: StepSource, mode: "evaluate" | "read", run?: ValueRun) =>
  chooseModel(step.config.harness, step.ctx as ContextContainer, {
    container: step.ctx,
    mode,
    where: makeWhere(step, { run }),
  });
export const evaluateStepModel = (step: StepSource, run: ValueRun) =>
  runStepModel(step, "evaluate", run);
export const stepModel = (step: StepSource) => runStepModel(step, "read");
export const stepCatalog = async (step: StepSource): Promise<StepCatalog> =>
  stepCatalogFromTable(
    await (await resolveStep(step)).draft.tools(),
    step.session.rootSessionId !== undefined,
  );
export const stepSystem = async (step: StepSource, draft?: HarnessStepDraft) =>
  HC.partsOf(await (draft ?? (await resolveStep(step)).draft).system());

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
  return { ...record, view: input.project(record.record) };
}

async function layerTurnContext(
  label: string,
  run: InternalLayerRun,
  turnContext: NonNullable<HD.HarnessDefinition["turnContext"]>,
  below: () => Promise<readonly EveModelMessage[]>,
): Promise<readonly EveModelMessage[]> {
  try {
    return await turnContext(ctxFor(run), once(below));
  } catch (error) {
    log.error(`Harness turnContext "${label}" failed; the turn fails.`, {
      error: toErrorMessage(error),
    });
    throw new DefinitionFailedError(label, error);
  }
}
