import { createHash, randomUUID } from "node:crypto";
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
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#compiler/resolve/graph.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";

export type ScheduleDispatchBundle = Pick<AgentNodeBundle, "compiledArtifactsSource" | "graph">;

export interface ScheduleDispatchTarget {
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
}

function channelsOfDispatchTarget(input: {
  readonly bundle?: ScheduleDispatchBundle;
  readonly target?: ScheduleDispatchTarget;
}): readonly ResolvedChannelDefinition[] {
  return input.target?.channels ?? input.bundle?.graph.root.channels ?? [];
}

export async function dispatchScheduledOccurrence(input: {
  readonly bundle?: ScheduleDispatchBundle;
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
  const channels = channelsOfDispatchTarget(input);
  const resolvedTarget: ScheduleDispatchTarget = input.target ?? {
    channels,
    ...(input.bundle?.compiledArtifactsSource !== undefined && {
      compiledArtifactsSource: input.bundle.compiledArtifactsSource,
    }),
  };
  const providerContext = () =>
    createScheduleProviderContext({
      abortSignal: new AbortController().signal,
      application: input.payload.eve.application,
      ...(input.bundle !== undefined && { bundle: () => input.bundle! }),
      target: () => resolvedTarget,
      collection: input.collection,
      runtime: () => input.runtime,
      definition: input.definition,
      namespace: input.namespace,
      operationId: randomUUID(),
      scope: input.payload.envelope.scope,
    });
  const result = await new ScheduleDispatcher({
    runtime: input.runtime,
    channels,
  }).triggerCollection({
    collectionId: input.collection,
    definition: input.definition,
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
  readonly bundle?: () => ScheduleDispatchBundle;
  readonly target?: () => ScheduleDispatchTarget;
  readonly collection: string;
  readonly definition: DynamicSchedulesDefinition<any, any, any>;
  readonly runtime: () => Runtime;
  readonly namespace?: string;
  readonly operationId: string;
  readonly scope: ScheduleScopeValue;
}): ScheduleProviderContext {
  return {
    abortSignal: input.abortSignal,
    collection: input.collection,
    namespace:
      input.namespace ?? deriveScheduleNamespace(input.application, input.collection, input.scope),
    operationId: input.operationId,
    target: {
      key: input.application,
      deliver: async ({ payload, occurrence }) => {
        await dispatchScheduledOccurrence({
          ...(input.bundle !== undefined && { bundle: input.bundle() }),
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

function deriveScheduleNamespace(
  application: string,
  collection: string,
  scope: ScheduleScopeValue,
): string {
  if (application.trim().length === 0) throw new Error("Schedule application must not be empty.");
  const digest = createHash("sha256")
    .update(JSON.stringify(["eve-schedule-namespace-v2", application, collection, scope]))
    .digest("base64url");
  return `eve-${digest}`;
}
