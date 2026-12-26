import { randomUUID } from "node:crypto";
import { scheduleDisplayName } from "#schedules/runtime/record.js";
import { ScheduleDispatcher } from "#channel/schedule.js";
import type { Runtime } from "#channel/types.js";
import type {
  DynamicSchedulesDefinition,
  ScheduleOccurrenceIdentity,
  ScheduleScopeValue,
} from "#schedules/subscription.js";
import type { ScheduleCollectionPayload } from "#schedules/runtime/payload.js";
import type { ScheduleProviderContext } from "#schedules/provider-types.js";
import { deriveScheduleNamespace } from "#schedules/runtime/queue-namespace.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";

export interface ScheduleDispatchTarget {
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
}

export async function dispatchScheduledOccurrence(input: {
  readonly target?: ScheduleDispatchTarget;
  readonly runtime: Runtime;
  readonly collection: string;
  readonly definition: DynamicSchedulesDefinition<any, any, any>;
  readonly occurrence: ScheduleOccurrenceIdentity;
  readonly payload: ScheduleCollectionPayload<unknown>;
  readonly namespace?: string;
  readonly verifyDelivery?: () => Promise<void>;
}): Promise<void> {
  const occurrence = {
    ...input.occurrence,
    displayName: scheduleDisplayName(input.occurrence.name),
  };
  const { provider } = input.definition;
  const channels = input.target?.channels ?? [];
  const resolvedTarget: ScheduleDispatchTarget = input.target ?? { channels };
  const namespace =
    input.namespace ??
    deriveScheduleNamespace(
      input.payload.eve.application,
      input.collection,
      input.payload.envelope.scope,
    );
  const providerContext = () =>
    createScheduleProviderContext({
      abortSignal: new AbortController().signal,
      application: input.payload.eve.application,
      target: () => resolvedTarget,
      collection: input.collection,
      runtime: () => input.runtime,
      definition: input.definition,
      namespace,
      operationId: randomUUID(),
      scope: input.payload.envelope.scope,
    });
  const result = await new ScheduleDispatcher({
    runtime: input.runtime,
    channels,
  }).triggerCollection({
    collectionId: input.collection,
    definition: input.definition,
    namespace,
    occurrence,
    payload: input.payload,
    schedule: {
      async disable() {
        await provider.disable(providerContext(), occurrence.name);
      },
      async delete() {
        await provider.delete(providerContext(), occurrence.name);
      },
    },
    verifyDelivery: input.verifyDelivery,
  });
  await input.definition.events?.["occurrence.dispatched"]?.({
    collection: input.collection,
    executionId: input.occurrence.executionId,
    name: occurrence.name,
    occurrence,
    scheduledAt: input.occurrence.scheduledAt,
    scheduleId: input.occurrence.scheduleId,
    sessionIds: result.sessions.map((session) => session.sessionId),
    schedule: input.payload.envelope,
    type: "occurrence.dispatched",
  });
}

export function createScheduleProviderContext(input: {
  readonly abortSignal: AbortSignal;
  readonly application: string;
  readonly target?: () => ScheduleDispatchTarget;
  readonly collection: string;
  readonly definition: DynamicSchedulesDefinition<any, any, any>;
  readonly runtime: () => Runtime;
  readonly namespace?: string;
  readonly operationId: string;
  readonly scope?: ScheduleScopeValue;
}): ScheduleProviderContext {
  const namespace =
    input.namespace ??
    (input.scope === undefined
      ? undefined
      : deriveScheduleNamespace(input.application, input.collection, input.scope));
  if (namespace === undefined) {
    throw new Error("Schedule provider context requires a namespace or scope.");
  }
  return {
    abortSignal: input.abortSignal,
    collection: input.collection,
    namespace,
    operationId: input.operationId,
    target: {
      key: input.application,
      deliver: async ({ payload, occurrence }) => {
        await dispatchScheduledOccurrence({
          ...(input.target !== undefined && { target: input.target() }),
          collection: input.collection,
          runtime: input.runtime(),
          definition: input.definition,
          occurrence: { ...occurrence, collection: input.collection },
          payload: payload as ScheduleCollectionPayload<unknown>,
        });
      },
    },
  };
}
