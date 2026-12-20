import {
  handleCallback,
  type MessageHandler,
  type RetryHandler,
} from "#compiled/@vercel/queue/index.js";
import { SchedulesApiError, SchedulesClient } from "#compiled/@vercel/schedules/index.js";

import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES } from "#schedules/internal/consumer-route.js";
import {
  expectScheduleQueueMessage,
  PermanentScheduleMessageError,
  verifyScheduleDelivery,
  type VerifiedScheduleMessage,
} from "#schedules/internal/verify-delivery.js";
import type {
  DynamicSchedulesDefinition,
  ScheduleOccurrenceIdentity,
} from "#schedules/subscription.js";
import {
  readVercelScheduleClientOptions,
  VERCEL_SCHEDULES_CLIENT_HEADERS,
} from "#schedules/providers/vercel.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { dispatchScheduledOccurrence } from "#schedules/runtime/dispatch-occurrence.js";
import {
  loadScheduleCollectionDefinition,
  ScheduleCollectionNotDeployedError,
} from "#schedules/runtime/load-collection.js";
import { parseSchedulePayload } from "#schedules/runtime/payload.js";
import { deriveEveScheduleQueueTopic } from "#schedules/runtime/queue-namespace.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";

export async function handleScheduleCollectionConsumer(
  config: NitroArtifactsConfig,
  request: Request,
): Promise<Response> {
  const { handler, retry } = createScheduleCollectionConsumer(config);
  return await handleCallback(handler, { retry })(request);
}

export function createScheduleCollectionConsumer(config: NitroArtifactsConfig): {
  readonly handler: MessageHandler<unknown>;
  readonly retry: RetryHandler;
} {
  return {
    handler: async (message, metadata) => {
      const queue = expectScheduleQueueMessage(message);
      const application = queue.payload.eve.application;
      const collection = queue.payload.eve.collection;
      const inProcess = config.kind === "development" ? config.inProcess : undefined;
      const inProcessAgent = inProcess?.getAgent();
      const overrideBundle = inProcessAgent?.compiled;
      const bundle =
        overrideBundle !== undefined
          ? overrideBundle
          : inProcessAgent !== undefined
            ? undefined
            : await getCompiledRuntimeAgentBundle({
                compiledArtifactsSource: resolveNitroCompiledArtifactsSource(config),
              });
      const agentName =
        bundle?.resolvedAgent.config?.name ?? inProcessAgent?.name ?? inProcessAgent?.id;
      if (agentName !== application)
        throw new PermanentScheduleMessageError("Schedule application does not match this agent.");
      if (
        !queue.namespace.startsWith("eve-") ||
        metadata.topicName !== deriveEveScheduleQueueTopic(application)
      )
        throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
      let definition: DynamicSchedulesDefinition<unknown>;
      if (bundle !== undefined) {
        try {
          definition = await loadScheduleCollectionDefinition(bundle, collection, {
            providerKind: "vercel",
          });
        } catch (error) {
          if (error instanceof ScheduleCollectionNotDeployedError)
            throw new PermanentScheduleMessageError(error.message);
          throw error;
        }
      } else {
        const match = resolveInlineScheduleCollections(
          inProcessAgent?.config?.schedules,
          agentName,
        ).find((entry) => entry.name === collection && entry.definition.provider.kind === "vercel");
        if (match === undefined) {
          throw new PermanentScheduleMessageError(
            `Schedule collection "${collection}" is not deployed on this agent.`,
          );
        }
        definition = match.definition;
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
          ...(bundle !== undefined && { bundle }),
          ...(bundle === undefined && {
            target: { channels: inProcessAgent?.channels?.() ?? [] },
          }),
          runtime:
            inProcess?.runtime ??
            (await workflowRuns.loadCreateRuntime())({
              compiledArtifactsSource:
                bundle?.compiledArtifactsSource ?? resolveNitroCompiledArtifactsSource(config),
            }),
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
