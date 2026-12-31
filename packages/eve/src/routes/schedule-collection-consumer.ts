import { handleCallback, type MessageHandler, type RetryHandler } from "@vercel/queue";
import { SchedulesApiError, SchedulesClient } from "@vercel/schedules";

import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { resolveHostArtifactsSource, type HostRouteRuntime } from "#routes/host-route-runtime.js";
import { EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES } from "#schedules/internal/consumer-route.js";
import {
  expectScheduleQueueMessage,
  PermanentScheduleMessageError,
  verifyScheduleDelivery,
  type VerifiedScheduleMessage,
} from "#schedules/internal/verify-delivery.js";
import {
  readVercelScheduleClientOptions,
  VERCEL_SCHEDULES_CLIENT_HEADERS,
} from "#schedules/providers/vercel.js";
import { dispatchScheduledOccurrence } from "#schedules/runtime/dispatch-occurrence.js";
import {
  loadScheduleCollectionDefinition,
  ScheduleCollectionNotDeployedError,
} from "#schedules/runtime/load-collection.js";
import { parseSchedulePayload } from "#schedules/runtime/payload.js";
import { deriveEveScheduleQueueTopic } from "#schedules/runtime/queue-namespace.js";
import type {
  DynamicSchedulesDefinition,
  ScheduleOccurrenceIdentity,
} from "#schedules/subscription.js";

export async function handleScheduleCollectionConsumer(
  runtime: HostRouteRuntime,
  request: Request,
): Promise<Response> {
  const { handler, retry } = createScheduleCollectionConsumer(runtime);
  return await handleCallback(handler, { retry })(request);
}

export function createScheduleCollectionConsumer(runtime: HostRouteRuntime): {
  readonly handler: MessageHandler<unknown>;
  readonly retry: RetryHandler;
} {
  return {
    handler: async (message, metadata) => {
      const queue = expectScheduleQueueMessage(message);
      const application = queue.payload.eve.application;
      const collection = queue.payload.eve.collection;
      const inProcess = runtime.development;
      const overrideAgent = inProcess?.getAgent();
      const source = overrideAgent?.source ?? resolveHostArtifactsSource(runtime);
      const agent =
        overrideAgent ?? (await resolveSessionAgentFromSource({ compiledArtifactsSource: source }));
      if ((agent.name ?? agent.config?.name) !== application)
        throw new PermanentScheduleMessageError("Schedule application does not match this agent.");
      if (
        !queue.namespace.startsWith("eve-") ||
        metadata.topicName !== deriveEveScheduleQueueTopic(application)
      )
        throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
      let definition: DynamicSchedulesDefinition<unknown>;
      try {
        definition = await loadScheduleCollectionDefinition(agent.config, collection, {
          providerKind: "vercel",
        });
      } catch (error) {
        if (error instanceof ScheduleCollectionNotDeployedError)
          throw new PermanentScheduleMessageError(error.message);
        throw error;
      }
      const occurrence: ScheduleOccurrenceIdentity = {
        collection,
        executionId: queue.executionId ?? metadata.messageId,
        name: queue.name,
        scheduleId: queue.scheduleId,
        scheduledAt: queue.scheduledAt ?? queue.firedAt ?? metadata.createdAt.toISOString(),
      };
      try {
        let payload;
        try {
          payload = parseSchedulePayload<unknown>(queue.payload.payload, {
            application,
            collection,
          });
        } catch {
          throw new PermanentScheduleMessageError("Scheduled collection request is invalid.");
        }
        await dispatchScheduledOccurrence({
          target: {
            channels: agent.channels?.() ?? [],
            compiledArtifactsSource: source,
          },
          runtime:
            inProcess?.runtime ??
            (runtime.data.kind === "production" && runtime.data.host === "world"
              ? (
                  await (await import("#routes/world-runtime.js")).resolveProductionWorldRuntime(
                    source,
                  )
                ).runtime
              : (await workflowRuns.loadCreateRuntime())({
                  compiledArtifactsSource: source,
                })),
          collection,
          definition,
          occurrence,
          payload,
          namespace: queue.namespace,
          verifyDelivery: async () =>
            verifyScheduleDelivery(
              queue,
              await getSchedule(definition, queue),
              application,
              metadata.topicName,
            ),
        });
      } catch (error) {
        const final =
          error instanceof PermanentScheduleMessageError ||
          metadata.deliveryCount >= EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES;
        if (final) {
          await definition.events?.["occurrence.failed"]?.({
            collection,
            executionId: occurrence.executionId,
            name: occurrence.name,
            occurrence,
            reason: error instanceof Error ? error.message : "Scheduled occurrence failed.",
            scheduledAt: occurrence.scheduledAt,
            scheduleId: occurrence.scheduleId,
            type: "occurrence.failed",
          });
        }
        throw error;
      }
    },
    retry(error) {
      return error instanceof PermanentScheduleMessageError
        ? { acknowledge: true as const }
        : undefined;
    },
  };
}

async function getSchedule(
  definition: DynamicSchedulesDefinition<unknown>,
  queue: VerifiedScheduleMessage,
) {
  try {
    return await new SchedulesClient({
      ...readVercelScheduleClientOptions(definition.provider),
      headers: VERCEL_SCHEDULES_CLIENT_HEADERS,
    }).get({ name: queue.name, namespace: queue.namespace });
  } catch (error) {
    if (error instanceof SchedulesApiError && error.status === 404)
      throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
    throw error;
  }
}
