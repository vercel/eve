import {
  handleCallback,
  type MessageHandler,
  type RetryHandler,
} from "#compiled/@vercel/queue/index.js";
import { SchedulesApiError, SchedulesClient } from "#compiled/@vercel/schedules/index.js";

import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES } from "#internal/schedules/consumer-route.js";
import { PermanentScheduleMessageError } from "#internal/schedules/permanent-error.js";
import {
  expectScheduleQueueMessage,
  verifyScheduleDelivery,
  type VerifiedScheduleMessage,
} from "#platform/vercel/schedules/verify-delivery.js";
import type {
  DynamicSchedulesDefinition,
  ScheduleOccurrenceIdentity,
} from "#public/schedules/subscription.js";
import {
  readVercelScheduleClientOptions,
  VERCEL_SCHEDULES_CLIENT_HEADERS,
} from "#platform/vercel/schedules/provider.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import { dispatchScheduledOccurrence } from "#runtime/schedules/dispatch-occurrence.js";
import {
  loadScheduleCollectionDefinition,
  ScheduleCollectionNotDeployedError,
} from "#runtime/schedules/load-collection.js";
import { parseSchedulePayload } from "#runtime/schedules/payload.js";
import { deriveEveScheduleQueueTopic } from "#runtime/schedules/queue-namespace.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";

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
      const overrideBundle = inProcess?.getAgent().compiled;
      const source =
        overrideBundle?.compiledArtifactsSource ?? resolveNitroCompiledArtifactsSource(config);
      const [bundle, manifest] = await Promise.all([
        overrideBundle !== undefined
          ? Promise.resolve(overrideBundle)
          : getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
        loadCompiledManifest({ compiledArtifactsSource: source }),
      ]);
      if (manifest.config.name !== application)
        throw new PermanentScheduleMessageError("Schedule application does not match this agent.");
      if (
        !queue.namespace.startsWith("eve-") ||
        metadata.topicName !== deriveEveScheduleQueueTopic(application)
      )
        throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
      let definition: DynamicSchedulesDefinition<unknown>;
      try {
        definition = await loadScheduleCollectionDefinition(bundle, collection, {
          manifest,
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
          bundle,
          runtime:
            inProcess?.runtime ??
            createWorkflowRuntime({
              compiledArtifactsSource:
                bundle.compiledArtifactsSource ?? resolveNitroCompiledArtifactsSource(config),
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
