import { traceConnectionEventRequest } from "#internal/nitro/routes/channel-request-instrumentation.js";
import {
  connectionEventAttributes,
  connectionEventError,
  connectionEventTraceContext,
} from "#tracing/eve/connection-events.js";
import { createLogger, logError } from "#internal/logging.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { connectionEventDestination } from "#runtime/subscriptions/path.js";
import { installedDurableHost, installedSubscriptionOwners } from "#execution/hosts.js";
import type {
  ConnectionEvent,
  ConnectionEventMethod,
  InboundConnectionEvent,
  VerifyConnectionEventResult,
} from "#public/definitions/connections/events.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, parseJsonValue } from "#shared/json.js";

const MAX_STATIC_WEBHOOK_BATCH_SIZE = 100;
const MAX_DELIVERY_ID_LENGTH = 256;
const MAX_EVENT_NAME_LENGTH = 256;

function extractRequestIp(request: Request): string | null {
  const ip = (request as { readonly ip?: unknown }).ip;
  return typeof ip === "string" && ip.length > 0 ? ip : null;
}

interface NormalizedStaticDelivery {
  readonly deliveryId: string;
  readonly event: ConnectionEvent;
  readonly auth: InboundConnectionEvent["auth"];
}

function normalizeStaticDelivery(raw: unknown): NormalizedStaticDelivery | undefined {
  if (!isObject(raw)) return undefined;
  const { deliveryId, name, data, eventId, timestamp, auth } = raw;
  if (
    typeof deliveryId !== "string" ||
    deliveryId.length === 0 ||
    deliveryId.length > MAX_DELIVERY_ID_LENGTH
  ) {
    return undefined;
  }
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_EVENT_NAME_LENGTH) {
    return undefined;
  }
  if (!isObject(data)) return undefined;
  let parsedData: Readonly<Record<string, unknown>>;
  try {
    parsedData = parseJsonObject(data);
  } catch {
    return undefined;
  }
  if (eventId !== undefined && (typeof eventId !== "string" || eventId.length === 0)) {
    return undefined;
  }
  if (timestamp !== undefined && (typeof timestamp !== "string" || timestamp.length === 0)) {
    return undefined;
  }
  if (auth !== undefined && auth !== null && !isObject(auth)) {
    return undefined;
  }
  return {
    deliveryId,
    auth: auth as InboundConnectionEvent["auth"],
    event: {
      eventId: eventId ?? deliveryId,
      name,
      timestamp: timestamp ?? new Date().toISOString(),
      data: parsedData,
      cursor: null,
    },
  };
}

function extractVerifiedDeliveries(
  result: VerifyConnectionEventResult,
):
  | { readonly kind: "reject"; readonly status: number }
  | { readonly kind: "respond"; readonly response: Response }
  | { readonly kind: "deliveries"; readonly items: readonly InboundConnectionEvent[] }
  | { readonly kind: "malformed" } {
  if (!isObject(result) || typeof result.ok !== "boolean") return { kind: "malformed" };
  if (!result.ok) {
    const status = result.status;
    if (status === 400 || status === 401 || status === 403) return { kind: "reject", status };
    return { kind: "reject", status: 401 };
  }
  if ("respond" in result && result.respond instanceof Response) {
    return { kind: "respond", response: result.respond };
  }
  if ("delivery" in result) {
    return { kind: "deliveries", items: [result.delivery] };
  }
  if ("deliveries" in result && Array.isArray(result.deliveries)) {
    return { kind: "deliveries", items: result.deliveries };
  }
  return { kind: "malformed" };
}

export async function handleConnectionEventRequest(
  input: {
    artifactsConfig: NitroArtifactsConfig;
    connectionName: string;
  },
  request: Request,
): Promise<Response> {
  return traceConnectionEventRequest(request, async (span) => {
    let stage = "load";
    let identifiers: Record<string, string> = {};
    try {
      const inProcessBundle =
        input.artifactsConfig.kind === "development"
          ? input.artifactsConfig.inProcess?.getAgent().compiled
          : undefined;
      const bundle =
        inProcessBundle ??
        (await getCompiledRuntimeAgentBundle({
          compiledArtifactsSource: resolveNitroCompiledArtifactsSource(input.artifactsConfig),
        }));
      const connection = bundle.resolvedAgent.connections.find(
        (candidate) => candidate.connectionName === input.connectionName,
      );
      const staticEvents = connection?.static_events;
      const managedEvents = connection?.experimental_events;

      if (staticEvents !== undefined) {
        if (!staticEvents.methods.includes(request.method as ConnectionEventMethod)) {
          return new Response(null, {
            status: 405,
            headers: { Allow: staticEvents.methods.join(", ") },
          });
        }
        stage = "verify";
        const path = connectionEventDestination(input.connectionName);
        const verified = await staticEvents.callbacks.verify(request, {
          connectionName: input.connectionName,
          path,
          requestIp: extractRequestIp(request),
        });
        const parsed = extractVerifiedDeliveries(verified);
        if (parsed.kind === "reject") return new Response(null, { status: parsed.status });
        if (parsed.kind === "malformed") return new Response(null, { status: 400 });
        if (parsed.kind === "respond") return parsed.response;
        if (parsed.items.length > MAX_STATIC_WEBHOOK_BATCH_SIZE) {
          return new Response(null, { status: 400 });
        }
        const normalized: NormalizedStaticDelivery[] = [];
        for (const item of parsed.items) {
          const delivery = normalizeStaticDelivery(item);
          if (delivery === undefined) return new Response(null, { status: 400 });
          normalized.push(delivery);
        }
        identifiers = connectionEventAttributes({
          connectionName: input.connectionName,
          deliveryId: normalized[0]?.deliveryId,
        });
        for (const [key, value] of Object.entries(identifiers)) span?.setAttribute(key, value);
        if (normalized.length === 0) return new Response(null, { status: 202 });
        stage = "handler";
        const requestTraceContext = connectionEventTraceContext(span?.spanContext());
        const owners = installedSubscriptionOwners?.() ?? installedDurableHost()?.subscriptions;
        if (owners?.deliverStatic === undefined) {
          throw new Error("This host does not support static connection event deliveries.");
        }
        const compiledArtifactsSource =
          bundle.compiledArtifactsSource ??
          resolveNitroCompiledArtifactsSource(input.artifactsConfig);
        for (const delivery of normalized) {
          await owners.deliverStatic({
            connectionName: input.connectionName,
            deliveryId: delivery.deliveryId,
            event: delivery.event,
            auth: delivery.auth,
            requestTraceContext,
            compiledArtifactsSource,
            bundle: inProcessBundle,
          });
        }
        return new Response(null, { status: 202 });
      }

      if (managedEvents === undefined) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }
      stage = "verify";
      const delivery = await managedEvents.backend.verify(request, {
        path: connectionEventDestination(input.connectionName),
      });
      const origin = delivery.context.eve;
      if (
        !isObject(origin) ||
        origin.version !== 1 ||
        typeof origin.sessionId !== "string" ||
        origin.sessionId.length === 0 ||
        origin.sessionId.length > 256 ||
        origin.sessionId.includes(":") ||
        typeof origin.bindingId !== "string" ||
        !/^[a-f0-9]{64}$/.test(origin.bindingId)
      )
        return new Response(null, { status: 400 });
      identifiers = connectionEventAttributes({
        connectionName: input.connectionName,
        sessionId: origin.sessionId,
        deliveryId: delivery.deliveryId,
        subscriptionId: delivery.subscriptionId,
      });
      for (const [key, value] of Object.entries(identifiers)) span?.setAttribute(key, value);
      stage = "handler";
      const requestTraceContext = connectionEventTraceContext(span?.spanContext());
      const owners = installedSubscriptionOwners?.() ?? installedDurableHost()?.subscriptions;
      if (owners === undefined) throw new Error("This host keeps no subscriptions.");
      const delivered = await owners.deliver(
        origin.bindingId,
        { kind: "connection", name: input.connectionName },
        {
          id: delivery.deliveryId,
          data: parseJsonValue(delivery),
          requestTraceContext,
        },
        bundle.compiledArtifactsSource ??
          resolveNitroCompiledArtifactsSource(input.artifactsConfig),
      );
      return new Response(null, { status: delivered ? 202 : 410 });
    } catch (error) {
      if (isObject(error) && error.code === "invalid_delivery")
        return new Response(null, { status: 401 });
      logError(
        createLogger("connection.events.receiver"),
        "connection event receipt failed",
        connectionEventError(error),
        { ...identifiers, stage },
      );
      return new Response(null, { status: 503, headers: { "Retry-After": "5" } });
    }
  });
}
