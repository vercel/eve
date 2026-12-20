import { createHash, timingSafeEqual } from "node:crypto";

import {
  handleCallback,
  type MessageHandler,
  type RetryHandler,
} from "#compiled/@vercel/queue/index.js";
import { SchedulesApiError, SchedulesClient } from "#compiled/@vercel/schedules/index.js";

import { ScheduleDispatcher } from "#channel/schedule.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
  EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES,
} from "#schedules/internal/consumer-route.js";
import { schedulesDisabledReason } from "#schedules/internal/disabled.js";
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
import { parseSchedulePayload } from "#schedules/runtime/payload.js";
import { deriveEveScheduleQueueTopic } from "#schedules/runtime/queue-namespace.js";
import { resolveScheduleByTaskNameFromConfig } from "#schedules/runtime/resolve-schedule.js";
import type {
  DynamicSchedulesDefinition,
  ScheduleOccurrenceIdentity,
} from "#schedules/subscription.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import { createBackendDispatchRuntime } from "./channel-route.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

/** Options accepted by {@link createScheduleHandler}. */
export interface ScheduleHandlerOptions {
  /** Custom authenticator for static schedule trigger requests. Return `false` for `401` or a `Response` directly. */
  readonly authorize?: (request: Request) => Promise<boolean | Response> | boolean | Response;
  /** Mount prefix to strip before matching schedule names (for example `/api/schedules`). */
  readonly basePath?: string;
  /** Shared bearer secret verified against `Authorization: Bearer <secret>` for static schedules. Defaults to `process.env.CRON_SECRET`. */
  readonly secret?: string;
  /** Optional fallback `waitUntil` scheduler used when no per-request `ctx.waitUntil` is provided. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

function stripBasePath(pathname: string, basePath?: string): string | undefined {
  let effective = pathname;
  if (basePath) {
    const base = basePath.replace(/\/+$/, "");
    if (effective === base) effective = "/";
    else if (effective.startsWith(`${base}/`)) effective = effective.slice(base.length);
    else return undefined;
  }
  return effective.replace(/^\/+|\/+$/g, "");
}

function constantTimeBearerMatch(header: string | null, expectedSecret: string): boolean {
  if (header === null || expectedSecret.length === 0) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) return false;
  const actual = createHash("sha256").update(match[1]!).digest();
  const expected = createHash("sha256").update(expectedSecret).digest();
  return timingSafeEqual(actual, expected);
}

async function authorizeStaticRequest(
  request: Request,
  options: ScheduleHandlerOptions,
): Promise<Response | undefined> {
  if (options.authorize !== undefined) {
    const decision = await options.authorize(request);
    if (decision instanceof Response) return decision;
    if (decision === true) return undefined;
    return Response.json({ error: "Unauthorized.", ok: false }, { status: 401 });
  }
  const secret = options.secret ?? process.env.CRON_SECRET ?? "";
  if (constantTimeBearerMatch(request.headers.get("authorization"), secret)) {
    return undefined;
  }
  return Response.json({ error: "Unauthorized.", ok: false }, { status: 401 });
}

function channelsFromBackend(
  backend: ReturnType<typeof getRuntimeBackend>,
): readonly ResolvedChannelDefinition[] {
  return (backend.channels?.entries() ?? []).map(([name, definition]) => ({
    adapter: definition.adapter,
    definition,
    exportName: "default",
    fetch: async () => new Response(null, { status: 404 }),
    logicalPath: `channels/${name}.ts`,
    method: "POST" as const,
    name,
    ...(definition.receive !== undefined && { receive: definition.receive }),
    sourceId: `runtime:channel:${name}`,
    sourceKind: "module",
    ...(definition.turnPolicy !== undefined && { turnPolicy: definition.turnPolicy }),
    urlPath: "/",
  }));
}

async function fetchVerifiedSchedule(
  definition: DynamicSchedulesDefinition<unknown>,
  queue: VerifiedScheduleMessage,
) {
  try {
    return await new SchedulesClient({
      ...readVercelScheduleClientOptions(definition.provider),
      headers: VERCEL_SCHEDULES_CLIENT_HEADERS,
    }).get({ name: queue.name, namespace: queue.namespace });
  } catch (error) {
    if (error instanceof SchedulesApiError && error.status === 404) {
      throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
    }
    throw error;
  }
}

function isCollectionConsumerRequest(pathname: string, relativePath: string): boolean {
  const consumerRelative = EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH.replace(/^\/+/, "");
  return (
    pathname === EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH ||
    relativePath === consumerRelative ||
    relativePath === "consumer"
  );
}

/**
 * Creates a fail-closed Fetch handler that executes static schedules (authenticated via
 * `authorize` or `Authorization: Bearer <secret|CRON_SECRET>`) and verified Vercel Queue
 * dynamic schedule collection callbacks declared on `runtime`.
 */
export function createScheduleHandler(
  runtime: EveRuntime,
  options: ScheduleHandlerOptions = {},
): FetchHandler {
  const backend = getRuntimeBackend(runtime);
  const schedules = backend.schedules;
  if (schedules === undefined || Object.keys(schedules).length === 0) {
    throw new Error(
      "No schedules are registered on this agent. Declare `schedules` on the agent config passed to `createAgent()`.",
    );
  }
  const channels = channelsFromBackend(backend);

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== "POST" && method !== "GET") {
      return Response.json(
        { error: "Method not allowed.", ok: false },
        { headers: { allow: "GET, POST" }, status: 405 },
      );
    }
    const url = new URL(request.url, "http://localhost");
    const relativePath = stripBasePath(url.pathname, options.basePath);
    if (relativePath === undefined) {
      return Response.json({ error: "Not found.", ok: false }, { status: 404 });
    }
    const disabledReason = schedulesDisabledReason();
    if (disabledReason !== undefined) {
      return Response.json({
        ok: true,
        skipped: "schedules-disabled",
        taskName: relativePath || url.searchParams.get("schedule") || "",
      });
    }

    const waitUntil = (task: Promise<unknown>): void => {
      task.catch(() => undefined);
      (ctx?.waitUntil ?? options.waitUntil)?.(task);
    };
    const dispatchRuntime = createBackendDispatchRuntime(runtime, backend, waitUntil);
    const info = await backend.info();
    const agentName = info.agentName ?? info.agentId;

    if (method === "POST" && isCollectionConsumerRequest(url.pathname, relativePath)) {
      const collections = resolveInlineScheduleCollections(schedules, agentName);
      const handler: MessageHandler<unknown> = async (message, metadata) => {
        const queue = expectScheduleQueueMessage(message);
        const application = queue.payload.eve.application;
        const collection = queue.payload.eve.collection;
        if (application !== agentName) {
          throw new PermanentScheduleMessageError(
            "Schedule application does not match this agent.",
          );
        }
        if (
          !queue.namespace.startsWith("eve-") ||
          metadata.topicName !== deriveEveScheduleQueueTopic(application)
        ) {
          throw new PermanentScheduleMessageError("Schedule delivery does not match this agent.");
        }
        const match = collections.find((entry) => entry.name === collection);
        if (match === undefined || match.definition.provider.kind !== "vercel") {
          throw new PermanentScheduleMessageError(
            `Schedule collection "${collection}" is not deployed on this agent.`,
          );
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
            collection,
            definition: match.definition,
            namespace: queue.namespace,
            occurrence,
            payload,
            runtime: dispatchRuntime,
            target: { channels },
            verifyDelivery: async () =>
              verifyScheduleDelivery(
                queue,
                await fetchVerifiedSchedule(match.definition, queue),
                application,
                metadata.topicName,
              ),
          });
        } catch (error) {
          const final =
            error instanceof PermanentScheduleMessageError ||
            metadata.deliveryCount >= EVE_SCHEDULE_CONSUMER_MAX_DELIVERIES;
          if (final) {
            await match.definition.events?.["occurrence.failed"]?.({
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
      };
      const retry: RetryHandler = (error) =>
        error instanceof PermanentScheduleMessageError ? { acknowledge: true as const } : undefined;
      return await handleCallback(handler, { retry })(request);
    }

    const denied = await authorizeStaticRequest(request, options);
    if (denied !== undefined) return denied;

    const taskName = relativePath || url.searchParams.get("schedule") || "";
    if (!taskName) {
      return Response.json({ error: "Not found.", ok: false }, { status: 404 });
    }
    let schedule;
    try {
      schedule = resolveScheduleByTaskNameFromConfig(taskName, schedules, agentName);
    } catch {
      return Response.json({ error: "Not found.", ok: false }, { status: 404 });
    }
    const dispatcher = new ScheduleDispatcher({ channels, runtime: dispatchRuntime });
    const result = await dispatcher.trigger({
      ...(schedule.markdown !== undefined && { markdown: schedule.markdown }),
      ...(schedule.run !== undefined && { run: schedule.run }),
      scheduleId: schedule.name,
    });
    return Response.json({
      ok: true,
      scheduleId: schedule.name,
      sessionIds: result.sessions.map((session) => session.sessionId),
    });
  };
}
