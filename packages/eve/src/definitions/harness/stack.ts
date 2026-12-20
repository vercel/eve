import type { LanguageModel, ModelMessage } from "ai";

import { ContextContainer, contextStorage, hasNativeAsyncContext } from "#context/container.js";
import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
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
import { withAgentApproval } from "#approval/agent.js";
import { overrideDeclarationVersion } from "#definitions/memo-version.js";
import { announce, placeAnchored } from "#definitions/messages.js";
import {
  type Callable as CoreCallable,
  type CatalogChannel,
  type CatalogSkill,
  type Route,
  type RouteContext,
  type StepCatalog,
} from "#shared/step-catalog.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { StackContinuationBuilder } from "#execution/core/continuation-driver.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import type { ModelProfile } from "#execution/model-port/prompt-cache.js";
import type { Announcement } from "#harness/announcements.js";
import { isRootOnlyTool, type HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { BackgroundTasksPort, HarnessSession } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { isDefinedModel } from "#models/definition.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import type { Approval } from "#approval/definition.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { SessionEvent, WrittenEvent } from "#protocol/session-event.js";
import { digestOf } from "#definitions/memo-version.js";
import type {
  AgentModelOptionsDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  PublicAgentStaticModelDefinition,
  PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
import { toErrorMessage } from "#shared/errors.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  HARNESS_STAGE,
  normalizeInstructionsInput,
  stagesOf,
  visitHarnessLayers,
  type Harness,
  type HarnessCallContext,
  type HarnessCallOverrides,
  type HarnessContext,
  type HarnessDefinition,
  type HarnessInstructionsContext,
  type HarnessModelPromptCache,
  type HarnessModelSnapshot,
  type HarnessObserverContext,
  type HarnessProjectToolOutputContext,
  type HarnessRequest,
  type HarnessStage,
  type HarnessTool,
  type HarnessToolsContext,
  type InstructionsInput,
  type InternalHarnessDefinition,
  type InternalHarnessRequestContext,
  type ToolDirectory,
  type ToolDirectoryEntry,
  type ToolDirectoryFilter,
  type ToolDirectoryNamespace,
  type ToolOutputFileStorageControl,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { validateHarnessRequest } from "#shared/validate-harness-request.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { serializeInputSchema, type ToolSchemaSource } from "#tools/schema.js";
import {
  coreToolDefinition,
  fromPublicTools,
  harnessObserverContext,
  mergeProvidedTools,
  partsOf,
  sectionsOf,
  structuredReplyTool,
  tasksSnapshotOf,
  toPublicTool,
  toPublicTools,
} from "./context.js";

const log = /*#__PURE__*/ createLogger("harness.step");

export type ModelChoice = LiveDynamicModelSelection;
type ResolvedModelChoice = { readonly choice: ModelChoice; readonly live?: ModelChoice };
type ResolveHarnessModel = (
  result: PublicAgentDynamicModelResult,
) => ResolvedModelChoice | Promise<ResolvedModelChoice>;
export const ChosenModelKey = /*#__PURE__*/ new ContextKey<{
  readonly reference: RuntimeModelReference;
}>("eve.model");

export function once<T>(fn: () => T | Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => (made ??= Promise.resolve().then(fn));
}

export interface LazyToolSource {
  readonly namespaces: readonly ToolDirectoryNamespace[];
  describe(name: string): Promise<ToolDirectoryEntry | undefined>;
  get?(name: string): HarnessToolDefinition | undefined;
  list(filter?: ToolDirectoryFilter): Promise<readonly ToolDirectoryEntry[]>;
  narrow?(excluded: ReadonlySet<string>): LazyToolSource;
  resolve(name: string): Promise<ToolEntry | undefined>;
}

export type ToolFinalizerContext = {
  readonly namespaces: readonly ToolDirectoryNamespace[];
  readonly subagent: boolean;
  readonly tools: Readonly<Record<string, HarnessTool>>;
};
export type ToolFinalizer = (
  ctx: ToolFinalizerContext,
  tool: HarnessTool,
) => boolean | { readonly description: string };

const toolFinalizers = new WeakMap<object, ToolFinalizer>();

export function withToolFinalizer<T extends object>(tool: T, finalize: ToolFinalizer): T {
  toolFinalizers.set(tool, finalize);
  return tool;
}

export type ToolEntry = {
  readonly definition: HarnessToolDefinition;
  readonly finalize?: ToolFinalizer;
  readonly source?: string;
  readonly route?: Route;
  readonly announcements?: Readonly<Record<string, Announcement>>;
};
export type ToolTable = {
  readonly agentApproval?: Approval;
  readonly buildCatalog?: (table: ToolTable) => StepCatalog;
  readonly catalog?: StepCatalog;
  readonly channels?: readonly CatalogChannel[];
  readonly entries: ReadonlyMap<string, ToolEntry>;
  readonly excludedTools?: ReadonlySet<string>;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly lazySource?: LazyToolSource;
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
  readonly backgroundTasks?: BackgroundTasksPort;
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> & {
    readonly state?: HarnessSession["state"];
  };
  readonly view?: () => SessionView;
};
export type StepSource = {
  readonly config: {
    readonly abortSignal?: AbortSignal;
    readonly harness: HarnessStack;
  };
  readonly ctx: ContextAccessor;
  readonly finalReplyOnly: boolean;
  readonly endsTurn?: boolean;
  readonly hostPorts?: {
    readonly host: { readonly backgroundTasks?: BackgroundTasksPort };
  };
  readonly session: Pick<HarnessSession, "outputSchema" | "rootSessionId"> & {
    readonly history?: readonly ModelMessage[];
    readonly state?: HarnessSession["state"];
  };
  readonly view?: () => SessionView;
};
export type ValueRun = {
  readonly abortSignal?: AbortSignal;
  readonly conversation: readonly ModelMessage[];
};
export type CallInput = {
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
  readonly turnLiveModel?: RuntimeModel;
  readonly turnModel?: RuntimeModelReference;
};
export type StepWhere = {
  readonly step?: StepInfo;
  readonly call?: CallInput;
  readonly commit?: CommitInput;
  readonly history?: readonly ModelMessage[];
  readonly metadataOnly?: true;
  readonly model?: ModelRequestWhere;
  readonly signal?: AbortSignal;
};
export type HarnessStepDraft = {
  readonly system: () => Promise<readonly Section[]>;
  readonly tools: () => Promise<ToolTable>;
  readonly context: () => Promise<readonly AnchoredEntry[]>;
  readonly turnContext: () => Promise<readonly EveModelMessage[]>;
  readonly announcements: () => Promise<Readonly<Record<string, Announcement>>>;
};

export { DefinitionFailedError } from "#shared/definition-error.js";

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
  readonly continuationBuilder?: StackContinuationBuilder;
  readonly definition?: HarnessDefinition;
  readonly staticTools?: ReadonlyMap<string, ToolEntry>;
  readonly slotIds?: readonly string[];
  readonly install?: (ctx: ContextContainer) => Promise<void>;
  readonly prepareTools?: (run: InternalLayerRun) => Promise<unknown>;
  readonly prepareSystem?: (run: InternalLayerRun) => Promise<unknown>;
  readonly prepareContext?: (run: InternalLayerRun) => Promise<unknown>;
  readonly prepareAnnouncements?: (run: InternalLayerRun) => Promise<unknown>;
  readonly resolveModel?: Resolver<ModelChoice | undefined>;
  readonly resolveHarnessModel?: ResolveHarnessModel;
  readonly resolveTools?: Resolver<ToolTable>;
  readonly resolveSystem?: Resolver<readonly Section[]>;
  readonly resolveContext?: Resolver<readonly AnchoredEntry[]>;
  readonly resolveTurnContext?: Resolver<readonly EveModelMessage[]>;
  readonly resolveAnnouncements?: Resolver<Readonly<Record<string, Announcement>>>;
  readonly resolveEffects?: (
    ctx: ContextContainer,
    commit: CommitInput,
    where: { readonly history?: readonly ModelMessage[]; readonly signal?: AbortSignal },
  ) => readonly Effect[];
};

export type HarnessStack = {
  readonly activeStages: number;
  readonly hitl?: import("#execution/core/hitl-handlers.js").HitlExecutionHandlers;
  readonly layers: readonly HarnessLayer[];
  readonly naked: boolean;
};
export const EMPTY_STACK: HarnessStack = { activeStages: 0, layers: [], naked: false };

type KeptModel = { readonly reference: RuntimeModelReference | null; readonly live?: true };

const ModelCacheKey = /*#__PURE__*/ new ContextKey<Readonly<Record<string, KeptModel>>>(
  "eve.harness.model",
);
const StackShapeKey = /*#__PURE__*/ new ContextKey<{
  readonly shape: string;
  readonly revision?: string;
}>("eve.harness.stackShape");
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
        definition ? Object.keys(definition).sort() : null,
      ]),
    ]);
    stackShapes.set(stack, shape);
  }
  const previous = ctx.get(StackShapeKey);
  const nextRevision = revision ?? previous?.revision;
  if (previous?.shape === shape && previous.revision === nextRevision) return false;
  ctx.set(StackShapeKey, definedFields({ revision: nextRevision, shape }));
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

function promptCacheOf(
  reference: RuntimeModelReference,
  profile?: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
): HarnessModelPromptCache | undefined {
  const anthropic = profile
    ? profile.anthropicCache
      ? { ttl: profile.anthropicCache.ttl }
      : profile.gateway && profile.provider === "anthropic"
        ? {}
        : undefined
    : reference.promptCache?.anthropic;
  const gateway = profile?.gateway === true ? true : undefined;
  const experimentalCacheAwareWaits =
    reference.experimentalCacheAwareWaits === true ? true : undefined;
  return anthropic || gateway || experimentalCacheAwareWaits
    ? definedFields({ anthropic, experimentalCacheAwareWaits, gateway })
    : undefined;
}

export function modelSnapshotOf(
  reference: RuntimeModelReference | undefined,
  identity?: { readonly provider?: string },
  profile?: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
): HarnessModelSnapshot | undefined {
  if (!reference) return undefined;
  return definedFields<HarnessModelSnapshot>({
    contextWindowTokens: reference.contextWindowTokens,
    id: reference.id,
    maxOutputTokens: reference.maxOutputTokens,
    promptCache: promptCacheOf(reference, profile),
    provider: identity?.provider,
    reasoning: reference.reasoning,
  });
}

const observerCtxFor = (run: InternalLayerRun): HarnessObserverContext => {
  const s = run.where.step;
  return harnessObserverContext(run.container, {
    backgroundTasks: s?.backgroundTasks,
    finalReplyOnly: s?.finalReplyOnly,
    history: run.where.history ?? run.where.call?.record ?? [],
    outputSchema: s?.session.outputSchema,
    session: s?.session,
    view: s?.view?.().projection.view,
  });
};

const instructionsCtxFor = (run: InternalLayerRun): HarnessInstructionsContext => ({
  ...observerCtxFor(run),
  model: run.model,
  tools: toPublicTools(run.tools, run.where.step?.session.rootSessionId !== undefined),
});

const ctxFor = (run: InternalLayerRun): HarnessContext => ({
  ...observerCtxFor(run),
  instructions: partsOf(run.system),
  model: run.model,
  tools: toPublicTools(run.tools, run.where.step?.session.rootSessionId !== undefined),
});

function publicLayer(
  definition: HarnessDefinition,
  label: string,
  index: number,
  resolveModel?: ResolveHarnessModel,
): HarnessLayer {
  const { provideTools } = definition;
  const staticTools =
    provideTools === undefined
      ? undefined
      : new Map<string, ToolEntry>(
          Object.entries(provideTools)
            .filter(([, def]) => def !== undefined)
            .map(([name, def]) => {
              const reg = registrationOf(def as object);
              return [
                name,
                definedFields<ToolEntry>({
                  definition: coreToolDefinition(name, def as ToolDefinition<any, any>),
                  finalize: toolFinalizers.get(def as object),
                  route: reg?.kind === "route" ? reg.route : undefined,
                  source: label,
                }),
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
  const tools = layer.definition?.tools;
  if (provided === undefined && tools === undefined) return undefined;
  const { label } = layer;
  return async (run, below) => {
    if (tools === undefined) return mergeProvidedTools(await below(), provided!, label);
    let lower: ToolTable | undefined;
    const resolvedLazy = new Map<string, ToolEntry>();
    const load = once(async () => {
      const base = await below();
      return (lower = provided === undefined ? base : mergeProvidedTools(base, provided, label));
    });
    const isSubagent = run.where.step?.session.rootSessionId !== undefined;
    const toolsCtx: HarnessToolsContext = {
      ...observerCtxFor(run),
      isSubagent,
      model: run.model,
      get namespaces() {
        return (lower ?? run.tools).lazySource?.namespaces ?? [];
      },
      resolveLazy: async (name) => {
        const table = await load();
        const existing = table.entries.get(name) ?? resolvedLazy.get(name);
        if (existing !== undefined) return toPublicTool(name, existing);
        const entry = await table.lazySource?.resolve(name);
        if (entry === undefined) return undefined;
        resolvedLazy.set(name, entry);
        return toPublicTool(name, entry);
      },
    };
    const chosen = await runInReadOnlyState(
      () =>
        tools(
          toolsCtx,
          once(async () => toPublicTools(await load(), isSubagent)),
        ),
      "tools",
    );
    return fromPublicTools(lower ?? EMPTY_TOOLS, chosen, label, resolvedLazy);
  };
}

export function resolveLayerTools(
  layer: HarnessLayer,
  run: InternalLayerRun,
  below: () => Promise<ToolTable>,
): Promise<ToolTable> | ToolTable {
  return (layer.resolveTools ?? publicToolsResolver(layer))?.(run, below) ?? below();
}

function publicSystemResolver(layer: HarnessLayer): Resolver<readonly Section[]> | undefined {
  const instructions = layer.definition?.instructions;
  if (instructions === undefined) return undefined;
  const { label } = layer;
  return async (run, below) => {
    if (typeof instructions !== "function") {
      const blocks = normalizeInstructionsInput(instructions, label);
      const lower = await below();
      return blocks.length
        ? [
            ...lower,
            ...blocks.map((block, i) =>
              section(
                label,
                block.text,
                definedFields({
                  cacheControl: block.cacheControl === true ? true : undefined,
                  order: SECTION_ORDER.dynamicInstructions + 1 + i,
                }),
              ),
            ),
          ]
        : lower;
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
  };
}

function layerStageResolver<T>(
  layer: HarnessLayer,
  stage: "Tools" | "System" | "Context" | "TurnContext" | "Announcements",
): Resolver<T> | undefined {
  const direct = layer[`resolve${stage}`] as Resolver<T> | undefined;
  if (direct !== undefined) return direct;
  const fallback: Resolver<any> | undefined =
    stage === "Tools"
      ? publicToolsResolver(layer)
      : stage === "System"
        ? publicSystemResolver(layer)
        : stage === "TurnContext" && typeof layer.definition?.turnContext === "function"
          ? (run, below) =>
              layerTurnContext(layer.label, run, layer.definition!.turnContext!, below)
          : undefined;
  return fallback;
}

export function stackOf(
  entries: readonly {
    readonly harness: Harness;
    readonly implicit?: true;
    readonly label: string;
  }[],
  resolveModel?: ResolveHarnessModel,
): HarnessStack {
  const resolved: { readonly definition: HarnessDefinition; readonly label: string }[] = [];
  let terminalPath: string | undefined;
  let activeStages = 0;
  for (const { harness, implicit, label } of entries) {
    if (implicit === true && terminalPath !== undefined) continue;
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

export const hasStage = (stack: HarnessStack, stage: HarnessStage): boolean =>
  (stack.activeStages & HARNESS_STAGE[stage]) !== 0;

export async function runHarnessObservers(
  ctx: ContextReader,
  stack: HarnessStack,
  events: readonly SessionEvent[],
  history: readonly ModelMessage[] = [],
): Promise<void> {
  if (!events.length || !hasStage(stack, "on")) return;
  const layers = stack.layers.filter((l) => l.definition?.on !== undefined);
  if (!layers.length) return;
  let observerContext: HarnessObserverContext | undefined;
  await runInReadOnlyState(async () => {
    for (const layer of layers.toReversed()) {
      const handlers = layer.definition!.on as Readonly<Record<string, unknown>>;
      for (const event of events) {
        const handler = handlers[event.type];
        if (typeof handler !== "function") continue;
        try {
          await handler(event, (observerContext ??= harnessObserverContext(ctx, { history })));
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

const blockingFailures = /*#__PURE__*/ new WeakMap<object, unknown>();

export function recordBlockingFailure(ctx: object, error: unknown): void {
  if (!blockingFailures.has(ctx)) blockingFailures.set(ctx, error);
}

export function takeBlockingFailure(ctx: object): unknown {
  if (!blockingFailures.has(ctx)) return undefined;
  const error = blockingFailures.get(ctx);
  blockingFailures.delete(ctx);
  return error ?? new Error("A blocking effect failed.");
}

function stageEntries<K extends "request" | "projectToolOutput">(
  stack: HarnessStack,
  stage: K,
): { readonly fn: NonNullable<InternalHarnessDefinition[K]>; readonly label: string }[] {
  if (!hasStage(stack, stage)) return [];
  return stack.layers.flatMap((layer) => {
    const fn = (layer.definition as InternalHarnessDefinition | undefined)?.[stage];
    return typeof fn === "function" ? [{ fn, label: layer.label }] : [];
  });
}

export function runRequestStage(
  stack: HarnessStack,
  makeCtx: () => InternalHarnessRequestContext,
  bottom: () => Promise<HarnessRequest>,
): Promise<HarnessRequest> {
  const layers = stageEntries(stack, "request");
  if (layers.length === 0) return bottom();
  let ctx: InternalHarnessRequestContext | undefined;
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

export interface ProjectToolOutputResult {
  readonly inlineFileStorage: "sandbox" | "inline";
  readonly output: ToolModelOutput;
}

export async function runProjectToolOutput(
  stack: HarnessStack,
  makeCtx: (storage: ToolOutputFileStorageControl) => HarnessProjectToolOutputContext,
  initial: ToolModelOutput,
): Promise<ProjectToolOutputResult> {
  let inlineFileStorage: "sandbox" | "inline" = "inline";
  const layers = stageEntries(stack, "projectToolOutput");
  if (layers.length === 0) return { inlineFileStorage, output: initial };
  const storage: ToolOutputFileStorageControl = {
    setInlineFileStorage(mode) {
      if (mode !== "sandbox" && mode !== "inline") {
        throw new Error(`Invalid inlineFileStorage mode: ${String(mode)}.`);
      }
      inlineFileStorage = mode;
    },
  };
  let ctx: HarnessProjectToolOutputContext | undefined;
  const output = await runOnion(
    layers,
    undefined,
    async ({ fn, label }, _, below) => {
      const next = await fn((ctx ??= makeCtx(storage)), () => below());
      if (next === null || typeof next !== "object") {
        throw new Error(`Harness projectToolOutput "${label}" must return a ToolModelOutput.`);
      }
      return next;
    },
    () => initial,
  );
  return { inlineFileStorage, output };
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
  return definedFields<CallAttemptRequest>({
    ...request,
    instructions: rebaseItems(request.instructions, prev.instructions, next.instructions, true),
    messages: rebaseItems(request.messages, prev.messages, next.messages, false),
    tools: next.tools !== undefined && request.tools === prev.tools ? next.tools : request.tools,
  });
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

const CALL_OVERRIDE_KEYS: readonly CallOverrideKey[] = [
  "instructions",
  "messages",
  "tools",
  "model",
  "reasoning",
  "maxOutputTokens",
  "providerOptions",
];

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
    return definedFields({ explicit, explicitProviderOptions, request: base });
  }
  const nextExplicit = new Set(explicit);
  const request: CallAttemptRequest = { ...base };
  for (const key of CALL_OVERRIDE_KEYS) {
    const val = override[key];
    if (val === undefined) continue;
    nextExplicit.add(key);
    Object.assign(request, {
      [key]:
        key === "instructions"
          ? normalizeInstructionsInput(val as InstructionsInput, "call.instructions")
          : key === "providerOptions"
            ? mergeProviderOptionsShallow(
                base.providerOptions,
                val as Readonly<Record<string, JsonObject>>,
              )
            : val,
    });
  }
  return definedFields({
    explicit: nextExplicit,
    explicitProviderOptions:
      override.providerOptions !== undefined
        ? mergeProviderOptionsShallow(explicitProviderOptions, override.providerOptions)
        : explicitProviderOptions,
    request,
  });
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
    ) => (
      options?: { readonly overflow?: boolean },
      request?: CallAttemptRequest,
      resolvedTarget?: TTarget,
    ) => Promise<boolean>;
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
  const rawCompact =
    baseCtx.purpose === "turn"
      ? (options?.bindCompact?.((transition) => {
          refreshes.push(transition);
        }) ?? baseCtx.compact)
      : undefined;
  const desc = (value: unknown) => ({ enumerable: true, value });
  const tasks = baseCtx.tasks ?? tasksSnapshotOf();
  const makeCtx = (
    request: CallAttemptRequest,
    modelSnapshot: HarnessModelSnapshot,
    explicit: ReadonlySet<CallOverrideKey>,
    resolvedTarget: TTarget | undefined,
  ): HarnessCallContext => {
    const staleAnchor =
      explicit.has("model") ||
      explicit.has("messages") ||
      explicit.has("instructions") ||
      explicit.has("tools");
    const entryEpoch = refreshes.length;
    return Object.create(baseCtx, {
      ...(rawCompact && {
        compact: {
          enumerable: true,
          value: (compactOptions?: { readonly overflow?: boolean }) =>
            rawCompact(compactOptions, fresh(entryEpoch, request), resolvedTarget),
        },
      }),
      ...(staleAnchor && { estimatedInputTokens: desc(undefined) }),
      model: desc(modelSnapshot),
      request: desc(stripCallModel(request)),
      ...(tasks !== undefined && { tasks: desc(tasks) }),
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
      return call(
        makeCtx(current, state.modelSnapshot, state.explicit, state.resolvedTarget),
        async (ov) => {
          const {
            explicit,
            explicitProviderOptions,
            request: merged,
          } = mergeCallOverride(current, ov, state.explicit, state.explicitProviderOptions);
          const epoch = refreshes.length;
          const rebased = fresh(entryEpoch, merged);
          let modelSnapshot = state.modelSnapshot;
          let request = rebased;
          let resolvedTarget = state.resolvedTarget;
          if (ov?.model !== undefined && options?.resolveModelSwitch !== undefined) {
            const switched = await options.resolveModelSwitch(
              definedFields({
                current: rebased,
                explicit,
                explicitProviderOptions,
                model: ov.model,
              }),
            );
            modelSnapshot = switched.model;
            request = { ...switched.request, model: ov.model };
            resolvedTarget = switched.target;
          } else if (ov?.model !== undefined) {
            modelSnapshot =
              typeof ov.model === "string"
                ? ov.model === state.modelSnapshot.id
                  ? state.modelSnapshot
                  : { id: ov.model }
                : { id: "modelId" in ov.model ? String(ov.model.modelId) : state.modelSnapshot.id };
          }
          return below({
            epoch,
            explicit,
            explicitProviderOptions,
            modelSnapshot,
            request,
            resolvedTarget,
          });
        },
      );
    },
    async ({ epoch: stateEpoch, explicit, explicitProviderOptions, request, resolvedTarget }) => {
      if (phase !== "ready") {
        throw new Error(
          'Harness "call" cannot invoke below() during or after a successful model attempt.',
        );
      }
      phase = "running";
      try {
        const result = await bottom(
          fresh(stateEpoch, request),
          definedFields({ explicit, explicitProviderOptions, resolvedTarget }),
        );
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
  extra: { readonly call?: CallInput; readonly metadataOnly?: true; readonly run?: ValueRun } = {},
): StepWhere => ({
  call: extra.call,
  history: extra.run?.conversation ?? extra.call?.record ?? step.session.history,
  metadataOnly: extra.metadataOnly,
  signal: extra.run?.abortSignal ?? step.config.abortSignal,
  step: {
    backgroundTasks: step.hostPorts?.host.backgroundTasks,
    endsTurn: step.endsTurn ?? false,
    finalReplyOnly: step.finalReplyOnly,
    session: step.session,
    view: step.view ? () => step.view!() : undefined,
  },
});

export function harnessStepDraft(
  stack: HarnessStack,
  input: RunInput & { readonly model?: HarnessModelSnapshot },
): HarnessStepDraft {
  const isCtx = input.container instanceof ContextContainer;
  if (isCtx) invalidateHarnessCaches(input.container, stack);
  const withCtx = <T>(fn: () => T): T =>
    isCtx ? contextStorage.run(input.container as ContextContainer, fn) : fn();
  const resolvedModel = input.model ?? modelSnapshotOf(currentModel(input.container));
  const runStageLayers = <T>(
    empty: T,
    stage: "Tools" | "System" | "Context" | "TurnContext" | "Announcements",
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
  const afterTools = <T>(empty: T, stage: "System" | "Context" | "Announcements") =>
    runStageLayers<T>(empty, stage, async () => baseRun(await loadTools(), []));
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
                definition: coreToolDefinition(
                  REPLY_TOOL_NAME,
                  structuredReplyTool(outputSchema, {
                    backgroundTasks: input.where.step?.backgroundTasks,
                    framework: true,
                    session: input.where.step?.session,
                  }),
                ),
                source: "eve.output-schema",
              },
            ],
          ]),
        };
  const runTools = runStageLayers<ToolTable>(baseTools, "Tools", async () =>
    baseRun(baseTools, []),
  );
  const loadTools = once(async () => {
    let resolved = await runTools();
    if (outputSchema !== undefined) {
      const missingReply = !resolved.entries.has(REPLY_TOOL_NAME);
      const excludedReply = resolved.excludedTools?.has(REPLY_TOOL_NAME) === true;
      if (missingReply || excludedReply) {
        const reply = baseTools.entries.get(REPLY_TOOL_NAME)!;
        let excludedTools = resolved.excludedTools;
        if (excludedReply) {
          const nextExcluded = new Set(excludedTools);
          nextExcluded.delete(REPLY_TOOL_NAME);
          excludedTools = nextExcluded.size > 0 ? nextExcluded : undefined;
        }
        resolved = {
          ...resolved,
          catalog: undefined,
          entries: missingReply
            ? new Map([...resolved.entries, [REPLY_TOOL_NAME, reply]])
            : resolved.entries,
          excludedTools,
        };
      }
    }
    return withCtx(() =>
      finalizeToolTable(resolved, input.where.step?.session.rootSessionId !== undefined),
    );
  });
  const loadSystem = afterTools<readonly Section[]>([], "System");
  return {
    announcements: afterTools<Readonly<Record<string, Announcement>>>({}, "Announcements"),
    context: afterTools<readonly AnchoredEntry[]>([], "Context"),
    system: loadSystem,
    tools: loadTools,
    turnContext: runStageLayers<readonly EveModelMessage[]>([], "TurnContext", async () =>
      baseRun(await loadTools(), await loadSystem()),
    ),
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
    stack.layers.flatMap((l) => {
      if (l.resolveModel !== undefined) return [l.resolveModel];
      const model = l.definition?.model;
      if (typeof model !== "function") return [];
      const key = `${l.id ?? l.label}:model`;
      const label = `${l.label}#model`;
      const resolveModel = l.resolveHarnessModel ?? resolveCoreModel;
      return [(run, below) => layerModel(key, label, run, model, below, resolveModel)];
    }),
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
  ctx.get(ChosenModelKey)?.reference ?? givenModel(ctx);

export const effectiveModelId = (ctx: Pick<ContextReader, "get">): string | undefined =>
  currentModel(ctx)?.id;

export const stepDraft = async (
  step: StepSource,
  call?: CallInput,
  model?: HarnessModelSnapshot,
  options?: { readonly metadataOnly?: true },
): Promise<HarnessStepDraft> =>
  harnessStepDraft(
    step.config.harness,
    definedFields({
      container: step.ctx,
      mode: "read" as const,
      model,
      where: makeWhere(step, { call, metadataOnly: options?.metadataOnly }),
    }),
  );

export async function evaluateStepValues(
  step: StepSource,
  run: ValueRun,
  options?: { readonly keepModel?: boolean; readonly evaluateTurnContext?: boolean },
): Promise<readonly EveModelMessage[]> {
  const container = step.ctx as ContextContainer;
  const stack = step.config.harness;
  const input: RunInput = { container, mode: "evaluate", where: makeWhere(step, { run }) };
  if (options?.keepModel !== true) await chooseModel(stack, container, input);
  const draft = harnessStepDraft(stack, input);
  await draft.tools();
  const withTurnContext = options?.evaluateTurnContext !== false;
  const stages = [
    draft.system,
    draft.context,
    draft.announcements,
    ...(withTurnContext ? [draft.turnContext] : []),
  ];
  if (!hasNativeAsyncContext) {
    for (const stage of stages) await stage();
  } else {
    for (const r of await Promise.allSettled(stages.map((stage) => stage()))) {
      if (r.status === "rejected") throw r.reason;
    }
  }
  return withTurnContext ? await draft.turnContext() : [];
}

const runStepModel = async (step: StepSource, mode: "evaluate" | "read", run?: ValueRun) =>
  chooseModel(step.config.harness, step.ctx as ContextContainer, {
    container: step.ctx,
    mode,
    where: makeWhere(step, { run }),
  });

export const evaluateStepModel = (step: StepSource, run: ValueRun) =>
  runStepModel(step, "evaluate", run);
export const stepModel = (step: StepSource) => runStepModel(step, "read");

const finalizeToolTable = (table: ToolTable, subagent = false): ToolTable => {
  if (table.catalog !== undefined) return table;
  let active = table;
  let entries: Map<string, ToolEntry> | undefined;
  let finalizerCtx: ToolFinalizerContext | undefined;
  for (const [name, entry] of table.entries) {
    if (entry.finalize === undefined) continue;
    finalizerCtx ??= {
      namespaces: table.lazySource?.namespaces ?? [],
      subagent,
      tools: toPublicTools(table, subagent),
    };
    const publicTool = finalizerCtx.tools[name];
    if (publicTool === undefined) continue;
    const outcome = runInReadOnlyState(() => entry.finalize!(finalizerCtx!, publicTool), "tools");
    if (outcome === true) continue;
    entries ??= new Map(table.entries);
    if (outcome === false) {
      entries.delete(name);
    } else if (outcome.description !== entry.definition.description) {
      entries.set(name, {
        ...entry,
        definition: {
          ...entry.definition,
          description: outcome.description,
          version: overrideDeclarationVersion(entry.definition.version, {
            description: outcome.description,
          }),
        },
      });
    }
  }
  const current = entries ?? table.entries;
  const reply = current.get(REPLY_TOOL_NAME);
  if (reply !== undefined) {
    entries ??= new Map(current);
    entries.delete(REPLY_TOOL_NAME);
    entries.set(REPLY_TOOL_NAME, reply);
  }
  if (entries !== undefined) active = { ...table, entries };
  return {
    ...active,
    catalog:
      active.buildCatalog !== undefined
        ? active.buildCatalog(active)
        : buildCoreStepCatalog(active, subagent),
  };
};

export function stepCatalogFromTable(table: ToolTable, subagent: boolean): StepCatalog {
  return finalizeToolTable(table, subagent).catalog!;
}

export async function stepCatalog(step: StepSource): Promise<StepCatalog> {
  return stepCatalogFromTable(
    await (await stepDraft(step)).tools(),
    step.session.rootSessionId !== undefined,
  );
}

export function matchesDirectoryFilter(e: ToolDirectoryEntry, f?: ToolDirectoryFilter): boolean {
  if (!f) return true;
  if (f.visibility && e.visibility !== f.visibility) return false;
  if (f.namespace && e.name !== f.namespace && !e.name.startsWith(`${f.namespace}__`)) return false;
  const q = f.query?.trim().toLowerCase();
  if (!q) return true;
  const hay = `${e.name} ${e.description}`.toLowerCase();
  return q.split(/\s+/u).every((tok) => hay.includes(tok));
}

export function buildToolDirectory(
  catalog: StepCatalog,
  sources?: ReadonlyMap<string, string>,
  lazySource?: LazyToolSource,
  routeDefinitions?: ReadonlyMap<string, HarnessToolDefinition>,
): ToolDirectory {
  const allEntries = new Map<string, HarnessToolDefinition>(catalog.entries);
  for (const [name, def] of catalog.advertised) {
    if (!allEntries.has(name)) allEntries.set(name, def);
  }
  if (routeDefinitions !== undefined) {
    for (const [name, def] of routeDefinitions) {
      if (!allEntries.has(name) && def.deferred !== true) allEntries.set(name, def);
    }
  }
  const toEntry = (
    name: string,
    def: HarnessToolDefinition,
    schemas: boolean,
  ): ToolDirectoryEntry => {
    const schema = (s: unknown) =>
      schemas && s ? (serializeInputSchema(s as ToolSchemaSource) ?? undefined) : undefined;
    const rawSource = sources?.get(name) ?? def.source;
    const isAgent =
      def.behavior?.handling?.kind === "dispatch" &&
      def.behavior.handling.target.kind !== "workflow-tool-call";
    const source = isAgent && !rawSource?.startsWith("subagent:") ? `agent:${name}` : rawSource;
    return definedFields<ToolDirectoryEntry>({
      description: catalog.describe(def),
      inputSchema: schema(def.inputSchema),
      name,
      outputSchema: schema(def.outputSchema),
      source,
      visibility:
        catalog.deferred.has(name) || (!catalog.advertised.has(name) && def.deferred === true)
          ? "hidden"
          : "direct",
    });
  };
  const entries = Object.freeze([...allEntries].map(([n, d]) => toEntry(n, d, false)));
  const dir: ToolDirectory = Object.freeze<ToolDirectory>({
    describe: async (n) => {
      const def = allEntries.get(n);
      return def ? toEntry(n, def, true) : await lazySource?.describe(n);
    },
    entries,
    has: (n) => allEntries.has(n) || lazySource?.get?.(n) !== undefined,
    list: async (f) => {
      const out = entries.filter((e) => matchesDirectoryFilter(e, f));
      if (f?.visibility === "direct" || !lazySource) return out;
      const extra = await lazySource.list(f);
      return extra.length ? [...out, ...extra.filter((e) => !allEntries.has(e.name))] : out;
    },
    namespaces: Object.freeze(lazySource?.namespaces ?? []),
  });
  return dir;
}

export interface CoreStepCatalogHooks {
  readonly ctx?: ContextReader;
  readonly defer?: boolean;
  readonly describe?: (definition: HarnessToolDefinition, callable: CoreCallable) => string;
  readonly extraNarrow?: (
    catalog: StepCatalog,
    advertised: Map<string, HarnessToolDefinition>,
    excluded: ReadonlySet<string>,
  ) => void;
  readonly registry?: ConnectionRegistry;
  readonly wrapDefinition?: (definition: HarnessToolDefinition) => HarnessToolDefinition;
}

export function buildCoreStepCatalog(
  table: ToolTable,
  subagent: boolean,
  narrowedExcluded?: ReadonlySet<string>,
  hooks?: CoreStepCatalogHooks,
): StepCatalog {
  const { connections, lazySource } = table;
  const combinedExcluded =
    table.excludedTools && narrowedExcluded
      ? new Set([...table.excludedTools, ...narrowedExcluded])
      : (table.excludedTools ?? narrowedExcluded);
  const entries = new Map<string, HarnessToolDefinition>();
  const deferred = new Map<string, HarnessToolDefinition>();
  const routes = new Map<string, Route>();
  const routeDefs = new Map<string, HarnessToolDefinition>();
  const sources = new Map<string, string>();
  const visibleEntries: [string, ToolEntry][] = [];
  for (const pair of table.entries) {
    const [name, e] = pair;
    if ((subagent && isRootOnlyTool(e.definition)) || combinedExcluded?.has(name)) continue;
    visibleEntries.push(pair);
    if (e.source !== undefined) sources.set(name, e.source);
    if (e.route) {
      routes.set(name, e.route);
      routeDefs.set(name, e.definition);
    } else {
      entries.set(name, e.definition);
      if (hooks?.defer !== false && e.definition.deferred) deferred.set(name, e.definition);
    }
  }
  const advertised = new Map<string, HarnessToolDefinition>();
  const wrap = hooks?.wrapDefinition;
  const wrapIf = (definition: HarnessToolDefinition | undefined) =>
    definition === undefined || wrap === undefined ? definition : wrap(definition);
  const applyLazyApproval = (
    definition: HarnessToolDefinition | undefined,
  ): HarnessToolDefinition | undefined => {
    if (definition === undefined || hooks !== undefined || table.agentApproval === undefined) {
      return definition;
    }
    if (
      definition.agentApprovalIncluded === true ||
      definition.frameworkAction !== undefined ||
      definition.interactionOnly === true
    ) {
      return definition;
    }
    return {
      ...definition,
      approval: withAgentApproval(table.agentApproval, definition.approval),
    };
  };
  const callableGet = (name: string) => {
    const direct = entries.get(name);
    if (direct !== undefined) return wrapIf(direct);
    if (combinedExcluded?.has(name)) return undefined;
    return wrapIf(applyLazyApproval(lazySource?.get?.(name)));
  };
  const get = (name: string) => wrapIf(advertised.get(name)) ?? callableGet(name);
  const base: CoreCallable & { readonly channels?: readonly CatalogChannel[] } = {
    agentApproval: table.agentApproval,
    ...(table.channels && { channels: table.channels }),
    connections,
    deferred,
    describe: (d: HarnessToolDefinition) =>
      hooks?.describe ? hooks.describe(d, base) : d.description,
    entries,
    get: callableGet,
    registry: hooks?.registry,
    skills: table.skills,
    subagent,
  };
  const advertisedNames = new Set<string>();
  let directory: ToolDirectory | undefined;
  let routeCtx!: RouteContext;
  const catalog: StepCatalog = {
    ...base,
    advertised,
    callable: base,
    ...(hooks?.ctx && { ctx: hooks.ctx }),
    get directory() {
      return (directory ??= buildToolDirectory(catalog, sources, lazySource, routeDefs));
    },
    ...(combinedExcluded && { excluded: combinedExcluded }),
    get,
    narrow: (excluded) => {
      if (!excluded.size) return catalog;
      const { catalog: _dropped, ...rest } = table;
      return buildCoreStepCatalog(
        {
          ...rest,
          connections: connections.filter((c) => !excluded.has(c.connectionName)),
          entries: new Map([...table.entries].filter(([n]) => !excluded.has(n))),
          ...(lazySource && { lazySource: lazySource.narrow?.(excluded) ?? lazySource }),
        },
        subagent,
        narrowedExcluded ? new Set([...narrowedExcluded, ...excluded]) : excluded,
        hooks,
      );
    },
    resolve: (call) => {
      const route = advertised.has(call.toolName) ? routes.get(call.toolName) : undefined;
      if (!route) {
        const definition = wrapIf(advertised.get(call.toolName));
        return definition && { call, definition };
      }
      const target = route.target(call.input, routeCtx);
      if ("issue" in target || routes.has(target.name)) return undefined;
      const definition = get(target.name);
      return (
        definition && { call: { ...call, input: target.input, toolName: target.name }, definition }
      );
    },
    routes,
    sources,
  };
  routeCtx = { advertisedNames, callable: base, catalog };
  for (const [name, e] of visibleEntries) {
    if (e.route ? !e.definition.deferred : !deferred.has(name)) {
      advertisedNames.add(name);
      advertised.set(
        name,
        e.route
          ? (e.route.build?.(e.definition, e.route, catalog, routeCtx) ?? e.definition)
          : e.definition,
      );
    }
  }
  if (narrowedExcluded?.size) hooks?.extraNarrow?.(catalog, advertised, narrowedExcluded);
  return catalog;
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

async function layerTurnContext(
  label: string,
  run: InternalLayerRun,
  turnContext: NonNullable<HarnessDefinition["turnContext"]>,
  below: () => Promise<readonly EveModelMessage[]>,
): Promise<readonly EveModelMessage[]> {
  const ctx = ctxFor(run);
  try {
    return await turnContext(ctx, once(below));
  } catch (error) {
    log.error(`Harness turnContext "${label}" failed; the turn fails.`, {
      error: toErrorMessage(error),
    });
    throw new DefinitionFailedError(label, error);
  }
}

const isSelection = (
  value: PublicAgentDynamicModelResult,
): value is PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition> =>
  typeof value === "object" && value !== null && "model" in value;

function definedModelOptions({
  gatewayAgentTag,
  providerOptions,
  promptCache,
  experimentalCacheAwareWaits,
}: AgentModelOptionsDefinition) {
  return definedFields({
    experimentalCacheAwareWaits,
    gatewayAgentTag,
    promptCache,
    providerOptions,
  });
}

function modelResultOf(choice: ModelChoice | undefined): PublicAgentDynamicModelResult | undefined {
  if (!choice) return undefined;
  const { reasoning, contextWindowTokens, id } = choice.reference;
  const model = (choice.model ?? id) as PublicAgentTurnModelDefinition;
  const modelOptions = definedModelOptions(choice.reference);
  const hasOptions = Object.keys(modelOptions).length > 0;
  return reasoning === undefined && contextWindowTokens === undefined && !hasOptions
    ? (model as PublicAgentDynamicModelResult)
    : definedFields({
        model,
        modelContextWindowTokens: contextWindowTokens,
        modelOptions: hasOptions ? modelOptions : undefined,
        reasoning,
      });
}

function mergeProviderOptionsRecord(
  base: RuntimeModelReference["providerOptions"],
  override: RuntimeModelReference["providerOptions"],
): RuntimeModelReference["providerOptions"] {
  if (!base) return override;
  if (!override) return base;
  const merged: Record<string, JsonObject> = { ...base };
  for (const [provider, opts] of Object.entries(override)) {
    merged[provider] = { ...merged[provider], ...opts };
  }
  return merged;
}

function mergeModelOptions(
  under: ModelChoice,
  chosen: PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition>,
): ModelChoice {
  const options = definedModelOptions(chosen.modelOptions ?? {});
  const providerOptions = mergeProviderOptionsRecord(
    under.reference.providerOptions,
    options.providerOptions,
  );
  const reference = {
    ...under.reference,
    ...definedFields({
      contextWindowTokens: chosen.modelContextWindowTokens,
      reasoning: chosen.reasoning,
    }),
    ...options,
    ...(providerOptions !== undefined && { providerOptions }),
  };
  return under.model === undefined ? { reference } : { model: under.model, reference };
}

function resolveCoreModel(result: PublicAgentDynamicModelResult): ResolvedModelChoice {
  if (typeof result === "string") return { choice: { reference: { id: result } } };
  if (isDefinedModel(result)) {
    const choice: ModelChoice = {
      model: result,
      reference: { credentialed: true, id: result.id },
    };
    return { choice, live: choice };
  }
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
  throw new Error("Harness model must return a model ID, language model, or options for one.");
}

async function layerModel(
  id: string,
  label: string,
  run: InternalLayerRun,
  model: NonNullable<HarnessDefinition["model"]>,
  below: () => Promise<ModelChoice | undefined>,
  resolveModel: ResolveHarnessModel,
): Promise<ModelChoice | undefined> {
  const { purpose = "turn", turnLiveModel, turnModel } = run.where.model ?? {};
  const loadBelow = once(below);
  const sessionId = run.container.get(SessionIdKey);
  if (sessionId === undefined) return await loadBelow();
  const liveKey = liveSessionKeyOf(run.container, sessionId);
  const existing = purpose === "turn" ? run.container.get(ModelCacheKey)?.[id] : undefined;
  if (purpose === "turn" && run.mode === "read") {
    if (existing?.reference == null) return await loadBelow();
    if (existing.live !== true) return { reference: existing.reference };
    const entries = liveModels.get(liveKey);
    const live = entries?.get(id);
    if (entries && live) {
      touchLiveSession(liveModels, liveKey, entries);
      return live;
    }
  }
  try {
    let under: ModelChoice | undefined;
    let called = false;
    const fallback: ModelChoice | undefined =
      purpose === "compaction" && turnModel !== undefined
        ? definedFields({ model: turnLiveModel, reference: turnModel })
        : undefined;
    const belowResult = once(
      async () => ((called = true), modelResultOf((under = await loadBelow()) ?? fallback)),
    );
    const chosen = await runInReadOnlyState(
      () => model(definedFields({ ...observerCtxFor(run), purpose, turnModel }), belowResult),
      "model",
    );
    let choice: ModelChoice | undefined;
    let live: ModelChoice | undefined;
    const effective = under ?? fallback;
    if (chosen !== undefined && !(called && chosen === (await belowResult()))) {
      if (
        called &&
        effective !== undefined &&
        isSelection(chosen) &&
        chosen.model === (effective.model ?? effective.reference.id)
      ) {
        choice = live = mergeModelOptions(effective, chosen);
      } else {
        ({ choice, live } = await resolveModel(chosen));
      }
    }
    if (purpose === "turn") {
      (run.container as ContextContainer).set(ModelCacheKey, {
        ...run.container.get(ModelCacheKey),
        [id]: definedFields({
          live: live ? (true as const) : undefined,
          reference: choice?.reference ?? null,
        }),
      });
      if (!live) liveModels.get(liveKey)?.delete(id);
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
