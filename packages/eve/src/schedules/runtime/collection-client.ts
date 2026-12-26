import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AlsContext } from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { ParentSessionKey, ScheduleNamespaceKey } from "#context/keys.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import {
  createScheduleProviderContext,
  type ScheduleDispatchTarget,
} from "#schedules/runtime/dispatch-occurrence.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { readScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import {
  isNotFoundScheduleError,
  isSingleAtPassedScheduleError,
} from "#schedules/providers/vercel.js";
import type { Runtime } from "#channel/types.js";
import {
  activeSessionRuntime,
  installedDurableHost,
  installedInProcessRuntime,
} from "#execution/hosts.js";
import {
  steeredModelCall,
  turnSteered,
  turnSteeredMessage,
} from "#connections/runtime/identity-hold.js";
import type {
  ScheduleClient,
  ScheduleClientCreate,
  ScheduleClientUpdate,
  SchedulePatch,
  DynamicSchedulesDefinition,
  ScheduleEnvelope,
  SchedulePage,
  SchedulePrincipalReference,
  ScheduleRecord,
  ScheduleScopeContext,
  ScheduleScopeResolverContext,
  ScheduleScopeValue,
  ScheduleTiming,
} from "#schedules/subscription.js";
import { projectScheduleRecord, scheduleDisplayName } from "#schedules/runtime/record.js";
import { byPrincipal } from "#schedules/scope.js";
import type { ScheduleProviderContext } from "#schedules/provider-types.js";
import {
  createScheduleCollectionPayload,
  validateSchedulePayload,
  parseSchedulePayload,
  type ScheduleCollectionPayload,
} from "#schedules/runtime/payload.js";
import {
  resolveScheduleTiming,
  validateScheduleListLimit,
  validateScheduleName,
} from "#schedules/runtime/validation.js";

export interface ScheduleBoundCallContext extends ScheduleScopeContext {
  readonly application: string;
  readonly collection: string;
  readonly ctx: AlsContext;
  readonly operationId?: () => string;
}

export interface PreparedScheduleCreate<TPrepared = unknown, TInput = unknown> {
  readonly displayName: string;
  readonly expression: import("#schedules/subscription.js").ScheduleTiming;
  readonly envelope: ScheduleEnvelope<TPrepared>;
  readonly input?: TInput;
}

export interface PreparedScheduleUpdate<TPrepared = unknown, TInput = unknown> {
  readonly name: string;
  readonly namespace: string;
  readonly expression?: import("#schedules/subscription.js").ScheduleTiming;
  readonly envelope?: ScheduleEnvelope<TPrepared>;
  readonly input?: TInput;
}

export type PreparedScheduleWrite = PreparedScheduleCreate | PreparedScheduleUpdate;

export interface ScheduleCollectionClient<TInput, TPrepared> extends ScheduleClient<TInput> {
  prepareCreate(
    input: ScheduleClientCreate<unknown>,
  ): Promise<PreparedScheduleCreate<TPrepared, TInput>>;
  create(
    input: ScheduleClientCreate<TInput>,
    approved?: PreparedScheduleCreate,
  ): Promise<import("#schedules/subscription.js").ScheduleRecord>;
  prepareUpdate(
    name: string,
    patch: ScheduleClientUpdate<unknown>,
  ): Promise<PreparedScheduleUpdate<TPrepared, TInput>>;
  update(
    name: string,
    patch: ScheduleClientUpdate<TInput>,
    approved?: PreparedScheduleUpdate,
  ): Promise<import("#schedules/subscription.js").ScheduleRecord>;
}

function noScheduledRuns(): never {
  throw new Error(
    "This host keeps no scheduled runs: run a schedule's occurrence from a deployed agent.",
  );
}

const NO_SCHEDULED_RUNS: Runtime = {
  createSession: async () => noScheduledRuns(),
  dispatchContinuation: async () => noScheduledRuns(),
  dispatchSession: async () => noScheduledRuns(),
  getEventStream: async () => noScheduledRuns(),
  getLineStream: async () => noScheduledRuns(),
  getStreamTailIndex: async () => noScheduledRuns(),
  getTurnState: async () => noScheduledRuns(),
  resolveContinuation: async () => noScheduledRuns(),
};

export const ScheduleDispatchTargetKey = new ContextKey<ScheduleDispatchTarget>(
  "eve.schedules.dispatchTarget",
);

function resolveScheduleDispatchTarget(ctx: Pick<ContextReader, "get">): ScheduleDispatchTarget {
  const direct = ctx.get(ScheduleDispatchTargetKey);
  if (direct !== undefined) return direct;
  const agent = ctx.get(SessionAgentKey);
  return {
    channels: agent?.channels?.() ?? [],
    ...(agent?.source !== undefined && { compiledArtifactsSource: agent.source }),
  };
}

export function createScheduleCollectionClient<TPayload, TPrepared = TPayload>(
  definition: DynamicSchedulesDefinition<TPayload, StandardSchemaV1<unknown, TPayload>, TPrepared>,
  callContext: ScheduleBoundCallContext,
): ScheduleCollectionClient<TPayload, TPrepared> {
  const nextOperationId = callContext.operationId ?? randomUUID;

  const contextFor = (
    operation: NonNullable<ScheduleScopeContext["operation"]>,
    name?: string,
  ): ScheduleScopeResolverContext => {
    const context = { ...callContext, operation } as ScheduleScopeContext & {
      operation: NonNullable<ScheduleScopeContext["operation"]>;
      name?: string;
    };
    if (name !== undefined) context.name = name;
    return context;
  };
  const resolveNamespace = async (
    operation: NonNullable<ScheduleScopeContext["operation"]>,
    name?: string,
  ): Promise<{ scope: ScheduleScopeValue; provider: ScheduleProviderContext }> => {
    if (steeredModelCall(callContext.ctx)) throw new Error(turnSteeredMessage("dynamic schedules"));
    const context = contextFor(operation, name);
    const scope =
      definition.scope === undefined
        ? byPrincipal(context)
        : await definition.scope({ ...context, operation });
    if (scope === null) throw new Error(`Schedule ${operation} is not available in this context.`);
    validateScope(scope);
    const provider = createScheduleProviderContext({
      abortSignal: callContext.abortSignal,
      application: callContext.application,
      target: () => resolveScheduleDispatchTarget(callContext.ctx),
      collection: callContext.collection,
      runtime: () => {
        const inProcess = installedInProcessRuntime();
        if (inProcess !== undefined) return inProcess;
        if (installedDurableHost() === undefined) return NO_SCHEDULED_RUNS;
        return activeSessionRuntime({
          compiledArtifactsSource: resolveScheduleDispatchTarget(callContext.ctx)
            .compiledArtifactsSource,
        });
      },
      definition,
      operationId: nextOperationId(),
      scope,
    });
    return { scope, provider };
  };

  const prepareEnvelope = async (
    value: unknown,
    scope: ScheduleScopeValue,
    operation: "create" | "update",
    name: string,
    expression: ScheduleTiming,
  ) => {
    const creator = principalReference(callContext.session.auth.current);
    if (creator === null)
      throw new Error("Writing a schedule payload requires an authenticated principal.");
    const validated = await validateSchedulePayload<TPayload>(definition.inputSchema, value);
    const editableInput =
      definition.preparePayload === undefined ? undefined : snapshotScheduleInput(validated);
    const preparedPayload = (
      definition.preparePayload === undefined
        ? validated
        : await definition.preparePayload(validated, {
            ...contextFor(operation, name),
            operation,
            name,
            expression,
          })
    ) as TPrepared;
    const stored = createScheduleCollectionPayload({
      application: callContext.application,
      collection: callContext.collection,
      envelope: { version: 3, payload: preparedPayload, scope, principal: creator },
      ...(definition.preparePayload !== undefined && { input: editableInput }),
    });
    return {
      envelope: stored.envelope,
      ...(stored.input !== undefined && { input: stored.input as TPayload }),
    };
  };

  const validateTiming = async (timing: ScheduleTiming): Promise<void> => {
    const expression = resolveScheduleTiming(timing);
    await definition.provider.validateExpression?.(expression);
  };

  const prepareUpdate = async (name: string, patch: ScheduleClientUpdate<unknown>) => {
    const unsupported = Object.keys(patch).filter(
      (key) => key !== "expression" && key !== "payload",
    );
    if (unsupported.length > 0)
      throw new Error(`Schedule update does not support: ${unsupported.join(", ")}.`);
    if (patch.expression === undefined && patch.payload === undefined)
      throw new Error("Schedule update requires an expression or replacement payload.");
    const normalized = validateScheduleName(name);
    if (patch.expression !== undefined) await validateTiming(patch.expression);
    const { scope, provider } = await resolveNamespace("update", normalized);
    const stored = await definition.provider.get(provider, normalized);
    if (stored === null) throw new Error("Schedule was not found in the authorized scope.");
    const preparedPayload =
      patch.payload === undefined
        ? undefined
        : await prepareEnvelope(
            patch.payload,
            scope,
            "update",
            normalized,
            patch.expression ?? stored.expression,
          );
    const prepared: PreparedScheduleUpdate<TPrepared, TPayload> = {
      name: normalized,
      namespace: provider.namespace,
      expression: patch.expression,
      envelope: preparedPayload?.envelope,
      ...(preparedPayload?.input !== undefined && { input: preparedPayload.input }),
    };
    return { prepared: snapshotPreparedWrite(prepared), provider };
  };

  const prepareCreation = async (input: ScheduleClientCreate<unknown>) => {
    const displayName = validateScheduleName(input.name);
    await validateTiming(input.expression);
    const { scope, provider } = await resolveNamespace("create", displayName);
    const preparedPayload = await prepareEnvelope(
      input.payload,
      scope,
      "create",
      displayName,
      input.expression,
    );
    const prepared = snapshotPreparedWrite({
      displayName,
      expression: input.expression,
      envelope: preparedPayload.envelope,
      ...(preparedPayload.input !== undefined && { input: preparedPayload.input }),
    });
    return { prepared, provider };
  };

  return {
    async prepareCreate(input) {
      return (await prepareCreation(input)).prepared;
    },
    async create(input, approved) {
      const { prepared, provider } = await prepareCreation(input);
      if (approved !== undefined && !isDeepStrictEqual(prepared, approved))
        throw new Error(
          "Schedule creation changed after approval. Request a new creation approval; no schedule was written.",
        );
      const name = `${prepared.displayName.slice(0, 218)}--${randomUUID()}`;
      const expression = resolveScheduleTiming(input.expression);
      const payload = createScheduleCollectionPayload({
        application: callContext.application,
        collection: callContext.collection,
        envelope: prepared.envelope,
        ...(prepared.input !== undefined && { input: prepared.input }),
      });
      return projectScheduleRecord(
        await definition.provider.create(provider, { expression, name, payload }),
      );
    },
    async prepareUpdate(name, patch) {
      return (await prepareUpdate(name, patch)).prepared;
    },
    async update(name, patch, approved) {
      const { prepared, provider } = await prepareUpdate(name, patch);
      if (approved !== undefined && !isDeepStrictEqual(prepared, approved))
        throw new Error(
          "Schedule update changed after approval. Request a new update approval; no schedule was written.",
        );
      const update: SchedulePatch<ScheduleCollectionPayload<TPrepared>> = {
        expression:
          prepared.expression === undefined
            ? undefined
            : resolveScheduleTiming(prepared.expression),
        payload:
          prepared.envelope === undefined
            ? undefined
            : createScheduleCollectionPayload({
                application: callContext.application,
                collection: callContext.collection,
                envelope: prepared.envelope,
                ...(prepared.input !== undefined && { input: prepared.input }),
              }),
      };
      return projectScheduleRecord(
        await definition.provider.update(provider, prepared.name, update),
      );
    },
    async delete(name) {
      const normalized = validateScheduleName(name);
      const { provider } = await resolveNamespace("delete", normalized);
      return await definition.provider.delete(provider, normalized);
    },
    async disable(name) {
      const normalized = validateScheduleName(name);
      const { provider } = await resolveNamespace("disable", normalized);
      return projectScheduleRecord(await definition.provider.disable(provider, normalized));
    },
    async enable(name) {
      const normalized = validateScheduleName(name);
      const { provider } = await resolveNamespace("enable", normalized);
      return projectScheduleRecord(await definition.provider.enable(provider, normalized));
    },
    async get(name) {
      const normalized = validateScheduleName(name);
      const { scope, provider } = await resolveNamespace("get", normalized);
      const [record, stored] = await Promise.all([
        definition.provider.get(provider, normalized),
        definition.provider.getPayload === undefined
          ? Promise.resolve(null)
          : definition.provider.getPayload(provider, normalized),
      ]);
      if (record === null) return null;
      const metadata = projectScheduleRecord(record);
      if (stored === null) return metadata;
      const parsed = parseSchedulePayload(stored, callContext);
      if (!isDeepStrictEqual(scope, parsed.envelope.scope))
        throw new Error("The stored schedule payload does not match the authorized scope.");
      if (parsed.input !== undefined) return { ...metadata, payload: parsed.input as TPayload };
      if (definition.preparePayload === undefined)
        return { ...metadata, payload: parsed.envelope.payload as TPayload };
      return metadata;
    },
    async invoke(name) {
      const normalized = validateScheduleName(name);
      const { provider } = await resolveNamespace("invoke", normalized);
      await definition.provider.invoke(provider, normalized);
    },
    async list(input = {}): Promise<SchedulePage> {
      const limit = validateScheduleListLimit(input.limit);
      const { provider } = await resolveNamespace("list");
      const query: { cursor?: string; limit?: number } = {};
      if (input.cursor?.trim()) query.cursor = input.cursor.trim();
      if (limit !== undefined) query.limit = limit;
      const page = await definition.provider.list(provider, query);
      return { ...page, data: page.data.map(projectScheduleRecord) };
    },
  };
}

function snapshotScheduleInput(value: unknown): unknown {
  try {
    const json = JSON.stringify(value);
    if (json === undefined || Buffer.byteLength(json) > 64 * 1024) throw new Error();
    return JSON.parse(json);
  } catch {
    throw new Error("Invalid scheduled collection payload; recreate the schedule.");
  }
}

function snapshotPreparedWrite<T extends PreparedScheduleWrite>(prepared: T): T {
  const json = JSON.stringify(prepared);
  if (Buffer.byteLength(json) > 64 * 1024)
    throw new Error(
      "Prepared schedule write exceeds the 64 KB limit, including timing and payload.",
    );
  return JSON.parse(json) as T;
}

function principalReference(
  auth: {
    readonly principalType: string;
    readonly authenticator: string;
    readonly issuer?: string;
    readonly principalId: string;
    readonly subject?: string;
  } | null,
): SchedulePrincipalReference | null {
  if (auth === null || auth.principalType === "anonymous" || auth.principalType === "runtime")
    return null;
  const reference: {
    type: string;
    authenticator: string;
    issuer?: string;
    principalId: string;
    subject?: string;
  } = {
    type: auth.principalType,
    authenticator: auth.authenticator,
    principalId: auth.principalId,
  };
  if (auth.issuer !== undefined) reference.issuer = auth.issuer;
  if (auth.subject !== undefined) reference.subject = auth.subject;
  return reference;
}

function validateScope(scope: ScheduleScopeValue): void {
  const values = typeof scope === "string" ? [scope] : scope;
  if (
    values.length === 0 ||
    values.some((value) => typeof value !== "string" || value.trim().length === 0)
  )
    throw new Error("Schedule scope must be a non-empty string or tuple of non-empty strings.");
}

export interface CurrentScheduleDisableOutcome {
  readonly name: string;
  readonly displayName: string;
  readonly state: "completed" | "deleted";
}

export async function disableCurrentSchedule(
  member: {
    readonly collection: string;
    readonly definition: DynamicSchedulesDefinition<any, any, any>;
  },
  ctx: AlsContext,
  abortSignal: AbortSignal,
): Promise<ScheduleRecord | CurrentScheduleDisableOutcome> {
  if (turnSteered(ctx)) throw new Error(turnSteeredMessage("dynamic schedules"));
  if (ctx.get(ParentSessionKey) !== undefined) {
    throw new Error("Only the root scheduled turn can disable the current schedule.");
  }
  const schedule = readSessionSchedule(ctx);
  const namespace = ctx.get(ScheduleNamespaceKey);
  if (
    schedule?.instance === undefined ||
    schedule.definition !== member.collection ||
    typeof namespace !== "string" ||
    namespace.length === 0
  ) {
    throw new Error("This turn was not started by a schedule in this collection.");
  }
  const agent = ctx.get(SessionAgentKey);
  const identity = readScheduleCollectionSource(
    member.definition,
    agent?.name ?? agent?.config?.name,
  );
  if (identity === undefined) {
    throw new Error(
      "Schedule collection must be a defineDynamicSchedules() definition exported from a module in agent/schedules/.",
    );
  }
  const provider = createScheduleProviderContext({
    abortSignal,
    application: identity.application,
    collection: member.collection,
    definition: member.definition,
    namespace,
    operationId: randomUUID(),
    runtime: () => {
      const inProcess = installedInProcessRuntime();
      if (inProcess !== undefined) return inProcess;
      if (installedDurableHost() === undefined) return NO_SCHEDULED_RUNS;
      return activeSessionRuntime({
        compiledArtifactsSource: resolveScheduleDispatchTarget(ctx).compiledArtifactsSource,
      });
    },
    target: () => resolveScheduleDispatchTarget(ctx),
  });
  try {
    return projectScheduleRecord(
      await member.definition.provider.disable(provider, schedule.instance),
    );
  } catch (error) {
    if (isSingleAtPassedScheduleError(error)) {
      const existing = await member.definition.provider.get(provider, schedule.instance);
      if (existing !== null) return projectScheduleRecord(existing);
      return {
        displayName: scheduleDisplayName(schedule.instance),
        name: schedule.instance,
        state: "completed",
      };
    }
    if (isNotFoundScheduleError(error)) {
      return {
        displayName: scheduleDisplayName(schedule.instance),
        name: schedule.instance,
        state: "deleted",
      };
    }
    throw error;
  }
}
