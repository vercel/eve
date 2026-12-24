import { channelOf } from "#definitions/frame.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ModelMessage } from "ai";

import { activeAlsContext, ContextContainer } from "#context/container.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import type { ContextReader } from "#context/key.js";
import type { SessionFrame } from "#dynamic/definition.js";
import { currentProjection } from "#harness/session-machine/current.js";
import { activeTurnIdOf, latestTurnIdOf, turnCoordinatesOf } from "#protocol/session-projection.js";
import {
  instrumentMemoryOperation,
  type InstrumentationMemoryRecord,
  type MemoryInstrumentation,
} from "#instrumentation/memory.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { configuredModelIdOf } from "#models/options.js";
import { createLogger } from "#context/logging.js";
import { defaultNamespace, type MemoryScope, type MemoryTurnContext } from "#memory/index.js";
import { steeredModelCall, turnSteeredMessage } from "#connections/runtime/identity-hold.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { runtimeNodeId } from "#execution/session/session-agent.js";
import type { ResolvedMemoryDefinition } from "#compiler/types.js";
import { trackPrincipalScope } from "#context/principal-scope.js";
import {
  createMemoryScope,
  type NormalizedMemoryRecallMessage,
  validateMemoryRecallResult,
} from "#memory/state.js";
import {
  readDefinitionsState,
  requireHistory,
  sessionIdOf,
  type InternalContext,
} from "#definitions/cached-slot.js";
import { defineState } from "#definitions/authoring/state.js";
import { placeAnchored } from "#definitions/messages.js";
import {
  effectiveModelId,
  observerCtxFor,
  type HarnessLayer,
  type InternalLayerRun,
} from "#definitions/harness/stack.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import type { JsonValue } from "#shared/json.js";
import { toolsLayer } from "#compiler/stack/tools.js";
import type { MemoryToolsContext } from "#memory/index.js";
import { isBrandedToolEntry } from "#tools/dynamic.js";
import { recordMemoryToolStore } from "#instrumentation/tracing/eve/agent-memory-instrumentation.js";
import { onBeforeCompactionCall } from "#execution/compaction/step.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

const log = createLogger("memory");

const instrumentations = new WeakMap<ContextContainer, MemoryInstrumentation>();

export function bindMemoryInstrumentation(
  ctx: ContextContainer,
  instrumentation: MemoryInstrumentation | undefined,
): void {
  if (instrumentation === undefined) instrumentations.delete(ctx);
  else instrumentations.set(ctx, instrumentation);
}

const neverAborted = new AbortController().signal;

interface MemoryCommitContext {
  readonly container: ContextContainer;
  readonly history: readonly ModelMessage[] | undefined;
  readonly signal: AbortSignal;
}

export interface MemoryLayerOptions {
  readonly appRoot?: string;
  readonly compactionModelId?: string;
  readonly defaultModelId?: string;
  readonly nodeId?: string;
}

interface MemoryRecallState extends Recalls {
  readonly callerScoped?: boolean;
  readonly configKey?: string;
  readonly compacted?: number | null;
  readonly principal?: SessionAuthContext | null;
  readonly steeredBy?: string;
  readonly turn?: number | null;
}

type RecallOutcome =
  | { readonly ok: true; readonly value: MemoryRecallState }
  | { readonly error: unknown; readonly ok: false };

interface InflightRecall {
  readonly promise: Promise<RecallOutcome>;
  readonly settled: () => boolean;
}

const EMPTY_RECALL_STATE: MemoryRecallState = {
  batches: [],
  cleared: null,
  compacted: null,
  scope: "",
};
const stepRecallCache = new WeakMap<ContextContainer, Map<string, MemoryRecallState>>();
const inflightRecallCache = new WeakMap<ContextContainer, Map<string, InflightRecall>>();

function stepCacheFor(container: ContextContainer): Map<string, MemoryRecallState> {
  let cache = stepRecallCache.get(container);
  if (cache === undefined) {
    cache = new Map();
    stepRecallCache.set(container, cache);
  }
  return cache;
}

function inflightCacheFor(container: ContextContainer): Map<string, InflightRecall> {
  let cache = inflightRecallCache.get(container);
  if (cache === undefined) {
    cache = new Map();
    inflightRecallCache.set(container, cache);
  }
  return cache;
}

function activeContainer(): ContextContainer | undefined {
  const store = activeAlsContext();
  return store instanceof ContextContainer ? store : undefined;
}

function principalKeyOf(principal: SessionAuthContext | null | undefined): string {
  return principal === undefined || principal === null ? "" : JSON.stringify(principal);
}

function buildMemoryHarness(
  memory: ResolvedMemoryDefinition,
  options?: MemoryLayerOptions,
): {
  readonly harness: Harness;
  readonly prepareTurnContext: (run: InternalLayerRun) => Promise<unknown>;
} {
  const id = `memory:${memory.slot}:recall`;
  const append = memory.supersede === "append";
  const recallState = defineState<MemoryRecallState>(
    `eve/memory:${memory.slot}:recall`,
    () => EMPTY_RECALL_STATE,
  );
  const latestEvaluated = new WeakMap<ContextContainer, MemoryRecallState>();

  const startRecallFor = (
    container: ContextContainer,
    scopeCtx: ScopeContext,
    history: readonly ModelMessage[],
    rawPrevious: MemoryRecallState,
    mode: "evaluate" | "prepare",
  ): {
    readonly cacheKey?: string;
    readonly entry?: InflightRecall;
    readonly inflight?: Map<string, InflightRecall>;
    readonly promise: Promise<RecallOutcome>;
  } => {
    const defsState = readDefinitionsState(container);
    const latest = defsState.latest;
    const revision = defsState.revision ?? "";
    const turn = latest["turn.started"] ?? null;
    if (turn === null) return { promise: Promise.resolve({ ok: true, value: EMPTY_RECALL_STATE }) };
    const cleared = latest["context.settled:clear"] ?? null;
    const compacted = append ? (latest["context.settled:compaction"] ?? null) : null;
    const previous: MemoryRecallState =
      append && compacted !== null && rawPrevious.compacted !== compacted
        ? {
            ...rawPrevious,
            batches: latestBatches(rawPrevious.batches),
            compacted,
          }
        : rawPrevious;
    const principal = principalOf(scopeCtx);
    const principalKey = principalKeyOf(principal);
    const steeredBy = (scopeCtx.session.auth.steeredBy ?? []).map(principalKeyOf).sort().join(",");
    const scopeKind = typeof memory.scope === "string" ? memory.scope : "fn";
    const configKey = `${revision}:${memory.namespace ?? ""}:${scopeKind}:${append ? "append" : "replace"}`;
    const cacheKey = `${id}:${configKey}:${turn}:${cleared ?? ""}:${compacted ?? ""}:${principalKey}:${steeredBy}`;
    const cache = stepCacheFor(container);
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return { promise: Promise.resolve({ ok: true, value: cached }) };
    if (
      previous.turn === turn &&
      previous.cleared === cleared &&
      (!append || (previous.compacted ?? null) === compacted) &&
      principalKeyOf(previous.principal) === principalKey &&
      (previous.steeredBy ?? "") === steeredBy &&
      previous.configKey === configKey
    ) {
      cache.set(cacheKey, previous);
      return { promise: Promise.resolve({ ok: true, value: previous }) };
    }
    const inflight = inflightCacheFor(container);
    const existing = inflight.get(cacheKey);
    if (existing !== undefined && (mode === "evaluate" || !existing.settled())) {
      return { cacheKey, entry: existing, inflight, promise: existing.promise };
    }
    let isSettled = false;
    const settled = () => isSettled;
    const promise: Promise<RecallOutcome> = (async () => {
      try {
        const recalled = await recallOnce(memory, { ...scopeCtx, history }, cleared, options);
        const next: MemoryRecallState =
          recalled === null
            ? {
                batches: [],
                cleared,
                compacted,
                configKey,
                principal,
                scope: "",
                steeredBy,
                turn,
              }
            : {
                ...accumulate(
                  previous.batches.length > 0 ? (previous as never) : null,
                  recalled,
                  validateMemoryRecallResult(recalled.result as never, memory.slot),
                  append,
                ),
                callerScoped: recalled.callerScoped,
                cleared,
                compacted,
                configKey,
                principal,
                steeredBy,
                turn,
              };
        const normalized: MemoryRecallState = JSON.parse(JSON.stringify(next));
        cache.set(cacheKey, normalized);
        if (inflight.get(cacheKey)?.settled === settled) inflight.delete(cacheKey);
        return { ok: true, value: normalized };
      } catch (error) {
        return { error, ok: false };
      } finally {
        isSettled = true;
      }
    })();
    const entry: InflightRecall = { promise, settled };
    inflight.set(cacheKey, entry);
    return { cacheKey, entry, inflight, promise };
  };

  const evaluateRecallFor = async (
    container: ContextContainer,
    scopeCtx: ScopeContext,
    history: readonly ModelMessage[],
    rawPrevious: MemoryRecallState,
  ): Promise<MemoryRecallState> => {
    const { cacheKey, entry, inflight, promise } = startRecallFor(
      container,
      scopeCtx,
      history,
      rawPrevious,
      "evaluate",
    );
    const outcome = await promise;
    if (!outcome.ok) {
      if (cacheKey !== undefined && entry !== undefined && inflight?.get(cacheKey) === entry) {
        inflight.delete(cacheKey);
      }
      throw outcome.error;
    }
    return outcome.value;
  };

  const prepareTurnContext = async (run: InternalLayerRun): Promise<void> => {
    const container = run.container instanceof ContextContainer ? run.container : activeContainer();
    if (container === undefined) return;
    const obs = observerCtxFor(run);
    const scopeCtx: ScopeContext = {
      abortSignal: obs.abortSignal ?? neverAborted,
      channel: obs.channel,
      conversation: obs.conversation,
      ctx: container,
      session: obs.session,
    };
    await startRecallFor(
      container,
      scopeCtx,
      toAiSdkMessages(obs.history),
      recallState.get(),
      "prepare",
    ).promise;
  };

  const harness = defineHarness({
    call: async (_ctx, below) => {
      const res = await below();
      const container = activeContainer();
      if (container !== undefined) {
        const evaluated = latestEvaluated.get(container);
        if (evaluated !== undefined && evaluated !== recallState.get()) {
          recallState.update(() => evaluated);
        }
        latestEvaluated.delete(container);
      }
      return res;
    },
    ...(memory.provider.capture?.["compaction.requested"] !== undefined && {
      compact: async (ctx, below) => {
        const container = activeContainer();
        let captured = false;
        let captureError: unknown;
        let captureFailed = false;
        const runCapture = async () => {
          if (captureFailed) throw captureError;
          if (captured || container === undefined) return;
          captured = true;
          try {
            await captureBeforeCompaction(
              memory,
              {
                container,
                history: toAiSdkMessages(ctx.history),
                signal: ctx.abortSignal,
              },
              {
                changeId: ctx.changeId ?? "",
                usageInputTokens: ctx.triggerInputTokens ?? null,
              },
              options,
            );
          } catch (error) {
            captureFailed = true;
            captureError = error;
            throw error;
          }
        };
        const detach =
          container === undefined ? undefined : onBeforeCompactionCall(container, runCapture);
        let compacted: Awaited<ReturnType<typeof below>>;
        try {
          compacted = await below();
        } finally {
          detach?.();
        }
        if (captureFailed) throw captureError;
        if (
          compacted === undefined ||
          compacted === ctx.history ||
          JSON.stringify(compacted) === JSON.stringify(ctx.history)
        ) {
          return compacted;
        }
        await runCapture();
        return compacted;
      },
    }),
    ...(memory.provider.capture?.["turn.completed"] !== undefined && {
      on: {
        "turn.settled": async (event, ctx) => {
          if (event.data.outcome !== "completed") return;
          const container = activeContainer();
          if (container === undefined) return;
          await captureTurn(
            memory,
            {
              container,
              history: toAiSdkMessages(ctx.history),
              signal: neverAborted,
            },
            options,
          );
        },
      },
    }),
    request: async (ctx, below) => {
      if (ctx.purpose !== "turn") return await below();
      const container = activeContainer();
      if (container === undefined) return await below();
      const scopeCtx: ScopeContext = {
        abortSignal: ctx.abortSignal ?? neverAborted,
        channel: ctx.channel,
        conversation: ctx.conversation,
        ctx: container,
        session: ctx.session,
      };
      const [req, current] = await Promise.all([
        below(),
        evaluateRecallFor(container, scopeCtx, toAiSdkMessages(ctx.history), recallState.get()),
      ]);
      latestEvaluated.set(container, current);
      if (current.batches.length === 0) return req;
      if (current.callerScoped === true) {
        if ((ctx.session.auth.steeredBy ?? []).length > 0) return req;
        if (principalKeyOf(current.principal) !== principalKeyOf(principalOf(scopeCtx))) return req;
      }
      const anchored = current.batches.flatMap(({ delimited, messages, turnId }) =>
        messages.map(({ content, id: itemId }) => ({
          message: createFrameworkUserMessage(
            "memory.load",
            formatRecalledMemoryMessage({
              append,
              content,
              delimited,
              itemId,
              slot: memory.slot,
            }),
          ),
          turnId,
        })),
      );
      if (anchored.length === 0) return req;
      const placed = placeAnchored(
        toAiSdkMessages(req.messages) as readonly HarnessModelMessage[],
        anchored,
      );
      return { ...req, messages: fromAiSdkMessages(placed) };
    },
    turnContext: async (ctx, below) => {
      const container = activeContainer();
      const lowerPromise = below();
      if (container === undefined) return await lowerPromise;
      const scopeCtx: ScopeContext = {
        abortSignal: ctx.abortSignal ?? neverAborted,
        channel: ctx.channel,
        conversation: ctx.conversation,
        ctx: container,
        session: ctx.session,
      };
      const [lower, next] = await Promise.all([
        lowerPromise,
        evaluateRecallFor(container, scopeCtx, toAiSdkMessages(ctx.history), recallState.get()),
      ]);
      recallState.update(() => next);
      return lower;
    },
  });

  return { harness, prepareTurnContext };
}

export function createMemoryHarness(
  memory: ResolvedMemoryDefinition,
  options?: MemoryLayerOptions,
): Harness {
  return buildMemoryHarness(memory, options).harness;
}

export function memoryLayer(
  memory: ResolvedMemoryDefinition,
  options?: MemoryLayerOptions,
): HarnessLayer {
  const { harness, prepareTurnContext } = buildMemoryHarness(memory, options);
  return {
    definition: harness.layers[0],
    id: `memory:${memory.slot}:recall`,
    label: memory.logicalPath,
    prepareTurnContext,
  };
}

async function captureTurn(
  memory: ResolvedMemoryDefinition,
  ctx: MemoryCommitContext,
  options?: MemoryLayerOptions,
): Promise<void> {
  const capture = memory.provider.capture!["turn.completed"]!;
  const container = ctx.container;
  const messages = requireHistory(ctx.history, memory.logicalPath);
  const turnContext = activeTurn(messages, container);
  const scopeCtx = commitScopeContext(ctx);
  const resolved = await resolveTrackedMemoryScope(memory, scopeCtx, options);
  if (resolved === null) return;
  if (resolved.callerScoped && (scopeCtx.session.auth.steeredBy ?? []).length > 0) return;
  const { scope } = resolved;
  const id = operationId(sessionIdOf(container), memory.slot, "turn.completed", turnContext);
  try {
    await instrumentMemoryOperation(
      instrumentations.get(container),
      {
        idempotencyKey: id,
        operationName: "upsert_memory",
        phase: "turn.completed",
        slot: memory.slot,
        storeId: scope.key,
        turnId: turnContext.id,
      },
      async () => {
        await capture({
          ...buildCallbackContext(),
          abortSignal: ctx.signal,
          memory: { scope, slot: memory.slot },
          messages,
          operationId: id,
          turn: turnContext,
        });
        return { value: undefined };
      },
    );
  } catch (error) {
    log.error("Completed-turn memory capture failed.", { error, slot: memory.slot });
  }
}

async function recallOnce(
  memory: ResolvedMemoryDefinition,
  ctx: ScopeContext & { readonly history: readonly ModelMessage[] | undefined },
  cleared: number | null,
  options?: MemoryLayerOptions,
): Promise<(RecallRecord & { readonly callerScoped: boolean }) | null> {
  const messages = requireHistory(ctx.history, memory.logicalPath);
  const turnContext = activeTurn(messages, ctx.ctx);
  const resolved = await resolveTrackedMemoryScope(memory, ctx, options);
  if (resolved === null) return null;
  if (resolved.callerScoped && (ctx.session.auth.steeredBy ?? []).length > 0) return null;
  const { scope } = resolved;
  const operation = operationId(ctx.session.id, memory.slot, "turn.started", turnContext);
  const result = await instrumentMemoryOperation(
    instrumentations.get(ctx.ctx),
    {
      idempotencyKey: operation,
      operationName: "search_memory",
      phase: "turn.started",
      slot: memory.slot,
      storeId: scope.key,
      turnId: turnContext.id,
    },
    async () => {
      const result = await memory.provider.recall["turn.started"]({
        ...buildCallbackContext(),
        abortSignal: ctx.abortSignal,
        memory: { scope, slot: memory.slot },
        messages,
        operationId: operation,
        turn: turnContext,
      });
      const records: InstrumentationMemoryRecord[] = (result?.messages ?? []).map((message) =>
        message.id === undefined
          ? { content: message.content }
          : { content: message.content, id: message.id },
      );
      return { outputRecords: records, recordCount: records.length, value: result };
    },
  );
  return {
    callerScoped: resolved.callerScoped,
    cleared,
    result: (result ?? null) as RecallRecord["result"],
    scope: scope.key,
    turnId: turnContext.id,
  };
}

function commitScopeContext(ctx: MemoryCommitContext): ScopeContext {
  const frame = buildCallbackContext();
  return {
    abortSignal: ctx.signal,
    channel: channelOf(ctx.container),
    ...(frame.conversation !== undefined && { conversation: frame.conversation }),
    ctx: ctx.container,
    session: { auth: frame.session.auth, id: frame.session.id },
  };
}

async function captureBeforeCompaction(
  memory: ResolvedMemoryDefinition,
  ctx: MemoryCommitContext,
  started: { readonly changeId: string; readonly usageInputTokens: number | null },
  options?: MemoryLayerOptions,
): Promise<void> {
  const capture = memory.provider.capture!["compaction.requested"]!;
  const container = ctx.container;
  try {
    const messages = requireHistory(ctx.history, memory.logicalPath);
    const scopeCtx = commitScopeContext(ctx);
    const resolved = await resolveTrackedMemoryScope(memory, scopeCtx, options);
    if (resolved === null) return;
    if (resolved.callerScoped && (scopeCtx.session.auth.steeredBy ?? []).length > 0) return;
    const { scope } = resolved;
    const turn =
      activeTurnIdOf(currentProjection(container)) === undefined
        ? null
        : activeTurn(messages, container);
    const id = [
      "eve-memory-operation-v1",
      sessionIdOf(container),
      "compaction.requested",
      started.changeId,
      memory.slot,
    ].join(":");
    await instrumentMemoryOperation(
      instrumentations.get(container),
      {
        idempotencyKey: id,
        operationName: "upsert_memory",
        phase: "compaction.requested",
        slot: memory.slot,
        storeId: scope.key,
        ...(turn !== null && { turnId: turn.id }),
      },
      async () => {
        await capture({
          ...buildCallbackContext(),
          abortSignal: ctx.signal,
          compaction: {
            modelId:
              options?.compactionModelId ??
              container.get(SessionAgentKey)?.settings.compaction?.model?.id ??
              effectiveModelId(container) ??
              options?.defaultModelId ??
              configuredModelIdOf(container.get(SessionAgentKey)?.config?.model) ??
              "unknown",
            usageInputTokens: started.usageInputTokens,
          },
          memory: { scope, slot: memory.slot },
          messages,
          operationId: id,
          turn,
        });
        return { value: undefined };
      },
    );
  } catch (error) {
    log.error("Memory capture before compaction failed; the compaction fails.", {
      error,
      slot: memory.slot,
    });
    throw error;
  }
}

interface RecallRecord {
  readonly cleared: number | null;
  readonly result: unknown;
  readonly scope: string;
  readonly turnId: string;
}

interface RecalledMessage {
  readonly content: string;
  readonly id?: string;
}

interface RecallBatch {
  readonly delimited?: true;
  readonly turnId: string;
  readonly messages: readonly RecalledMessage[];
}

interface Recalls {
  readonly cleared: number | null;
  readonly scope: string;
  readonly batches: readonly RecallBatch[];
}

export function accumulate(
  previous: JsonValue,
  recalled: RecallRecord,
  messages: readonly NormalizedMemoryRecallMessage[],
  append = false,
): Recalls {
  const earlier = previous as Recalls | null;
  const matching =
    earlier?.batches !== undefined &&
    earlier.cleared === recalled.cleared &&
    earlier.scope === recalled.scope
      ? earlier.batches
      : [];
  const legacyTurn = matching.some(
    ({ delimited, turnId }) => turnId === recalled.turnId && delimited !== true,
  );
  const kept = matching.filter(({ turnId }) => turnId !== recalled.turnId);
  const live = new Map<string, string>();
  for (const batch of kept) {
    for (const message of batch.messages) {
      if (message.id !== undefined) live.set(message.id, message.content);
    }
  }
  const added: RecalledMessage[] = messages
    .filter(({ content, itemKey }) => itemKey === undefined || live.get(itemKey) !== content)
    .map(({ content, itemKey }) =>
      itemKey === undefined ? { content } : { content, id: itemKey },
    );
  if (added.length > 0) {
    kept.push(
      legacyTurn
        ? { messages: added, turnId: recalled.turnId }
        : { delimited: true, messages: added, turnId: recalled.turnId },
    );
  }
  return {
    batches: append ? kept : latestBatches(kept),
    cleared: recalled.cleared,
    scope: recalled.scope,
  };
}

function latestBatches(batches: readonly RecallBatch[]): RecallBatch[] {
  const seen = new Set<string>();
  const latest: RecallBatch[] = [];
  for (let i = batches.length - 1; i >= 0; i--) {
    const batch = batches[i]!;
    const messages = batch.messages.filter(({ id }) => {
      if (id === undefined) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (messages.length > 0) latest.push({ ...batch, messages });
  }
  return latest.reverse();
}

export function formatRecalledMemoryMessage(input: {
  readonly append: boolean;
  readonly content: string;
  readonly delimited?: boolean | undefined;
  readonly itemId?: string | undefined;
  readonly slot: string;
}): string {
  const raw =
    input.append && input.itemId !== undefined
      ? `Memory record ${input.slot}/${input.itemId}. Use only the latest version of this record.\n\n${input.content}`
      : input.content;
  if (!input.delimited) return raw;
  const body = raw.replaceAll(/<\/recalled_memory/gi, (match) => `<\\/${match.slice(2)}`);
  return `<recalled_memory slot="${input.slot}">\n${body}\n</recalled_memory>`;
}

export interface ScopeContext {
  readonly abortSignal: AbortSignal;
  readonly channel: SessionFrame["channel"];
  readonly conversation?: SessionFrame["conversation"];
  readonly ctx: InternalContext["ctx"];
  readonly session: Pick<SessionFrame["session"], "auth" | "id">;
}

interface TrackedMemoryScope {
  readonly callerScoped: boolean;
  readonly scope: MemoryScope;
}

async function resolveTrackedMemoryScope(
  memory: Pick<ResolvedMemoryDefinition, "namespace" | "scope" | "slot">,
  ctx: ScopeContext,
  options?: MemoryLayerOptions,
): Promise<TrackedMemoryScope | null> {
  const { used: callerScoped, value: scope } =
    typeof memory.scope === "function"
      ? await trackPrincipalScope(() =>
          (memory.scope as Extract<typeof memory.scope, Function>)({
            abortSignal: ctx.abortSignal,
            channel: ctx.channel,
            ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
            session: { auth: ctx.session.auth, id: ctx.session.id },
          }),
        )
      : { used: false, value: memory.scope };
  if (scope === null) return disabled(memory.slot, "scope");
  const fallbackAppRoot =
    typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "";
  const namespaceContext = {
    appRoot: options?.appRoot ?? ctx.ctx.get(SessionAgentKey)?.appRoot ?? fallbackAppRoot,
    node: options?.nodeId ?? runtimeNodeId(ctx.ctx.get(SessionAgentKey) ?? {}),
    slot: memory.slot,
  };
  const namespace =
    memory.namespace === undefined
      ? defaultNamespace(namespaceContext)
      : typeof memory.namespace === "function"
        ? await memory.namespace(namespaceContext)
        : memory.namespace;
  if (namespace === null) return disabled(memory.slot, "namespace");
  return { callerScoped, scope: createMemoryScope({ namespace, scope, slot: memory.slot }) };
}

export async function resolveMemoryScope(
  memory: Pick<ResolvedMemoryDefinition, "namespace" | "scope" | "slot">,
  ctx: ScopeContext,
): Promise<MemoryScope | null> {
  return (await resolveTrackedMemoryScope(memory, ctx))?.scope ?? null;
}

function disabled(slot: string, resolver: "namespace" | "scope"): null {
  if (isEveDevEnvironment())
    log.info("Memory slot is disabled for this operation", { resolver, slot });
  return null;
}

export function principalOf(ctx: Pick<SessionFrame, "session">): SessionAuthContext | null {
  return ctx.session.auth.current;
}

function activeTurn(messages: readonly ModelMessage[], ctx: ContextReader): MemoryTurnContext {
  const projection = currentProjection(ctx);
  const turnId = activeTurnIdOf(projection) ?? latestTurnIdOf(projection) ?? "";
  const { sequence } = turnCoordinatesOf(projection, turnId);
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role !== "user") end -= 1;
  let start = end;
  while (start > 0 && messages[start - 1]!.role === "user") start -= 1;
  return Object.freeze({
    id: turnId,
    input: Object.freeze(messages.slice(start, end)),
    sequence,
  });
}

function operationId(
  sessionId: string,
  slot: string,
  phase: string,
  turn: MemoryTurnContext,
): string {
  return [
    "eve-memory-operation-v1",
    sessionId,
    String(turn.sequence),
    turn.id.length === 0 ? "standalone" : turn.id,
    phase,
    slot,
  ].join(":");
}

export function memoryToolsLayer(
  memory: ResolvedMemoryDefinition,
  options?: MemoryLayerOptions,
): HarnessLayer {
  return toolsLayer({ logicalPath: `tools/${memory.slot}.ts`, slug: memory.slot }, (ctx) =>
    memoryTools(memory, ctx, options),
  );
}

export async function memoryTools(
  memory: ResolvedMemoryDefinition,
  ctx: InternalContext,
  options?: MemoryLayerOptions | string,
) {
  const resolvedOptions: MemoryLayerOptions | undefined =
    typeof options === "string" ? { nodeId: options } : options;
  const { provider, slot } = memory;
  if (provider.tools === undefined) return null;
  const turn = readDefinitionsState(ctx.ctx).latest["turn.started"] ?? null;
  const steeredBy = ctx.session.auth.steeredBy;
  const resolved = await ctx.memo(
    {
      principal: principalOf(ctx),
      turn,
      ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
    },
    () => resolveTrackedMemoryScope(memory, ctx, resolvedOptions),
  );
  if (resolved === null) return null;
  const { callerScoped, scope } = resolved;
  const context: { -readonly [K in keyof MemoryToolsContext]: MemoryToolsContext[K] } = {
    abortSignal: ctx.abortSignal,
    channel: ctx.channel,
    memory: { scope, slot },
    session: ctx.session,
  };
  if (ctx.conversation !== undefined) context.conversation = ctx.conversation;
  const result = await provider.tools(context);
  if (result === null) return null;
  if (typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`Memory slot "${slot}" provider.tools() must return a tool map or null.`);
  }
  return Object.fromEntries(
    Object.entries(result).map(([key, tool]) => {
      const name = `${slot}__${key}`;
      if (!isBrandedToolEntry(tool)) {
        throw new Error(`Memory provider tool "${name}" must be created with defineTool().`);
      }
      const description =
        memory.description === undefined
          ? tool.description
          : `${memory.description}\n\n${tool.description}`;
      return [
        name,
        {
          ...tool,
          description,
          execute(input: unknown, toolContext: Parameters<typeof tool.execute>[1]) {
            if (callerScoped && steeredModelCall()) {
              throw new Error(turnSteeredMessage(`memory "${slot}"`));
            }
            recordMemoryToolStore(scope.key, slot);
            return tool.execute(input, toolContext);
          },
        },
      ];
    }),
  );
}
