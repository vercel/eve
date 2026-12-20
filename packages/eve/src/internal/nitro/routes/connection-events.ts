import { traceConnectionEventRequest } from "#internal/nitro/routes/channel-request-instrumentation.js";
import {
  connectionEventAttributes,
  connectionEventError,
  connectionEventTraceContext,
} from "#instrumentation/tracing/eve/connection-events.js";
import { createLogger, logError } from "#context/logging.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { connectionEventDestination } from "#execution/subscriptions/path.js";
import { installedDurableHost, installedSubscriptionOwners } from "#execution/hosts.js";
import { isObject } from "#shared/guards.js";
import { parseJsonValue } from "#shared/json.js";

export async function handleConnectionEventRequest(
  input: {
    artifactsConfig: NitroArtifactsConfig;
    connectionName: string;
  },
  request: Request,
): Promise<Response> {
  return traceConnectionEventRequest(request, async (span) => {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    let stage = "load";
    let identifiers: Record<string, string> = {};
    try {
      const inProcessAgent =
        input.artifactsConfig.kind === "development"
          ? input.artifactsConfig.inProcess?.getAgent()
          : undefined;
      const inProcessBundle = inProcessAgent?.compiled;
      const bundle =
        inProcessBundle ??
        (inProcessAgent !== undefined
          ? undefined
          : await getCompiledRuntimeAgentBundle({
              compiledArtifactsSource: resolveNitroCompiledArtifactsSource(input.artifactsConfig),
            }));
      const connections =
        bundle?.resolvedAgent.connections ?? inProcessAgent?.connections?.() ?? [];
      const events = connections.find(
        (connection) => connection.connectionName === input.connectionName,
      )?.experimental_events;
      if (events === undefined) return new Response(null, { status: 404 });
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
      let owners = installedSubscriptionOwners?.() ?? installedDurableHost()?.subscriptions;
      if (owners === undefined && input.artifactsConfig.kind === "production") {
        const { installWorkflowHost } = await import("#internal/nitro/routes/runtime-stack.js");
        installWorkflowHost();
        owners = installedDurableHost()?.subscriptions;
      }
      if (owners === undefined) throw new Error("This host keeps no subscriptions.");
      const deliveryTarget =
        bundle?.compiledArtifactsSource ??
        (inProcessAgent !== undefined
          ? undefined
          : resolveNitroCompiledArtifactsSource(input.artifactsConfig));
      const delivered = await owners.deliver(
        origin.bindingId,
        { kind: "connection", name: input.connectionName },
        {
          id: delivery.deliveryId,
          data: parseJsonValue(delivery),
          requestTraceContext,
        },
        deliveryTarget,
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
