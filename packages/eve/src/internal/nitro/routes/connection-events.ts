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
import { handleWebhookIngress } from "#runtime/webhooks/ingress.js";
import { installedDurableHost, installedSubscriptionOwners } from "#execution/hosts.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue } from "#shared/json.js";

function extractRequestIp(request: Request): string | null {
  const ip = (request as { readonly ip?: unknown }).ip;
  return typeof ip === "string" && ip.length > 0 ? ip : null;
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
      const webhooks = connection?.experimental_webhooks;
      if (webhooks !== undefined) {
        const requestTraceContext = connectionEventTraceContext(span?.spanContext());
        return await handleWebhookIngress({
          request,
          source: { kind: "connection", name: input.connectionName },
          path: connectionEventDestination(input.connectionName),
          methods: webhooks.methods,
          verify: webhooks.verify,
          requestIp: extractRequestIp(request),
          compiledArtifactsSource:
            bundle.compiledArtifactsSource ??
            resolveNitroCompiledArtifactsSource(input.artifactsConfig),
          bundle: inProcessBundle,
          requestTraceContext,
          onVerified: (occurrences) => {
            identifiers = connectionEventAttributes({
              connectionName: input.connectionName,
              deliveryId: occurrences[0]?.id,
            });
            for (const [key, value] of Object.entries(identifiers)) span?.setAttribute(key, value);
          },
        });
      }

      const events = connection?.experimental_events;
      if (events === undefined) {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        return new Response(null, { status: 404 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }
      stage = "verify";
      const delivery = await events.backend.verify(request, {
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
