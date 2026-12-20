import { channelOf } from "#definitions/frame.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ModelMessage } from "ai";

import type { FactOf } from "#protocol/session-events/facts.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import type { ContextContainer } from "#context/container.js";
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
import { createLogger } from "#context/logging.js";
import { defaultNamespace, type MemoryScope, type MemoryTurnContext } from "#memory/index.js";
import { steeredModelCall, turnSteeredMessage } from "#connections/runtime/identity-hold.js";
import { compiledBundleOf, SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { runtimeNodeId } from "#runtime/sessions/session-agent.js";
import type { ResolvedMemoryDefinition } from "#runtime/types.js";
import { trackPrincipalScope } from "#context/principal-scope.js";
import {
  createMemoryScope,
  type NormalizedMemoryRecallMessage,
  validateMemoryRecallResult,
} from "#memory/state.js";
import {
  cachedSlot,
  committed,
  digestOf,
  prepareSlot,
  readDefinitionsState,
  readSlot,
  requireHistory,
  sessionIdOf,
  slotValueOf,
  writeSlot,
  type Evaluate,
  type InternalContext,
} from "#definitions/cached-slot.js";
import { effectiveModelId, type HarnessLayer } from "#definitions/harness/stack.js";
import { createFrameworkUserMessage } from "#harness/messages.js";
import { toolsLayer } from "#compiler/stack/tools.js";
import type { MemoryToolsContext } from "#memory/index.js";
import { isBrandedToolEntry } from "#tools/dynamic.js";
import { recordMemoryToolStore } from "#instrumentation/tracing/eve/agent-memory-instrumentation.js";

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

export function memoryLayer(
  memory: ResolvedMemoryDefinition,
  options?: MemoryLayerOptions,
): HarnessLayer {
  const id = `memory:${memory.slot}:recall`;
  const spec = { id, label: memory.logicalPath };
  const append = memory.supersede === "append";
  const evaluateRecall: Evaluate = async (evaluation, previous) => {
    const latest = readDefinitionsState(evaluation.ctx).latest;
    const turn = latest["turn.started"] ?? null;
    if (turn === null) return null;
    const cleared = latest["context.settled:clear"] ?? null;
    const steeredBy = evaluation.session.auth.steeredBy;
    const recalled = await evaluation.memo(
      {
        cleared,
        principal: principalOf(evaluation),
        turn,
        ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
      },
      () => recallOnce(memory, evaluation, cleared, options),
    );
    if (recalled === null) return null;
    const messages = validateMemoryRecallResult(recalled.result as never, memory.slot);
    const recalls = accumulate(previous ?? null, recalled, messages, append);
    return { value: recalls.batches.length === 0 ? null : parseJsonValue(recalls) };
  };
  return {
    ...spec,
    prepareContext: (run) => prepareSlot(run, spec, evaluateRecall),
    resolveContext: async (run, below) => {
      const lower = await below();
      const kept = await cachedSlot(run, spec, evaluateRecall);
      const added = (slotValueOf<Recalls | null | undefined>(kept?.value)?.batches ?? []).flatMap(
        ({ delimited, messages, turnId }) =>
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
      return [...lower, ...added];
    },
    resolveEffects: (container, commit, where) => {
      const commitCtx: MemoryCommitContext = {
        container,
        history: where.history,
        signal: where.signal ?? neverAborted,
      };
      return [
        ...committed(commit, "context.started").flatMap((started) =>
          started.data.kind === "compaction" && memory.provider.capture?.["compaction.requested"]
            ? [
                {
                  blocking: true as const,
                  id: `memory:${memory.slot}:compaction`,
                  label: memory.logicalPath,
                  run: () => captureBeforeCompaction(memory, commitCtx, started, options),
                },
              ]
            : [],
        ),
        ...(append &&
        committed(commit, "context.settled").some(
          ({ data }) => data.kind === "compaction" && data.outcome === "completed",
        )
          ? [
              {
                id: `memory:${memory.slot}:prune`,
                label: memory.logicalPath,
                run: async () => pruneRecalls(container, id),
              },
            ]
          : []),
        ...committed(commit, "turn.settled").flatMap((settled) =>
          settled.data.outcome === "completed" && memory.provider.capture?.["turn.completed"]
            ? [
                {
                  id: `memory:${memory.slot}:capture`,
                  label: memory.logicalPath,
                  run: () => captureTurn(memory, commitCtx, options),
                },
              ]
            : [],
        ),
      ];
    },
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
  ctx: InternalContext,
  cleared: number | null,
  options?: MemoryLayerOptions,
): Promise<RecallRecord | null> {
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
  started: FactOf<"context.started">,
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
    const turn = started.data.turnId === undefined ? null : activeTurn(messages, container);
    const id = [
      "eve-memory-operation-v1",
      sessionIdOf(container),
      "compaction.requested",
      started.data.changeId,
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
              compiledBundleOf(container)?.turnAgent.model?.id ??
              "unknown",
            usageInputTokens: started.data.trigger?.inputTokens ?? null,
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

function pruneRecalls(ctx: ContextContainer, id: string): void {
  const slot = readSlot(ctx, id);
  if (slot === undefined || slot.value === null) return;
  const recalls = slotValueOf<Recalls>(slot.value);
  const value = parseJsonValue({ ...recalls, batches: latestBatches(recalls.batches) });
  const digest = digestOf(value);
  if (digest === slot.digest) return;
  writeSlot(ctx, id, { digest, since: readDefinitionsState(ctx).latest["*"] ?? slot.since, value });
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
    appRoot:
      options?.appRoot ??
      compiledBundleOf(ctx.ctx)?.resolvedAgent.metadata?.appRoot ??
      fallbackAppRoot,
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
