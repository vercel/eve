import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import type { SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { installedInProcessRuntime } from "#execution/hosts.js";
import { subscriptionDeliveryWorkflowReference } from "#execution/workflow-references.js";
import {
  createWorkflowRuntime,
  startWorkflowOnCurrentDeployment,
} from "#execution/workflow-runtime.js";
import type { ConnectionEvent } from "#public/definitions/connections/events.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { SessionAgentKey, type CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { createConnectionEventDispatchers } from "#runtime/subscriptions/dispatch-helpers.js";
import { withConnectionEventSpan } from "#tracing/eve/connection-events.js";

export interface StaticConnectionEventDeliveryInput {
  readonly kind: "static-connection-event";
  readonly connectionName: string;
  readonly deliveryId: string;
  readonly event: ConnectionEvent;
  readonly auth: SessionAuthContext | null | undefined;
  readonly requestTraceContext?: SpanContext;
  readonly origin: {
    readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
    readonly deploymentId: string;
  };
}

export interface StaticConnectionEventDispatchInput {
  readonly connectionName: string;
  readonly deliveryId: string;
  readonly event: ConnectionEvent;
  readonly auth: SessionAuthContext | null | undefined;
  readonly requestTraceContext?: SpanContext;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly bundle?: CompiledBundle;
}

export function isStaticConnectionEventDeliveryInput(
  value: unknown,
): value is StaticConnectionEventDeliveryInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value as { kind?: unknown }).kind === "static-connection-event"
  );
}

export function connectionAppAuth(connectionName: string): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "connection-events",
    principalId: connectionName,
    principalType: "service",
  };
}

export async function startStaticConnectionEventDelivery(
  input: StaticConnectionEventDispatchInput,
): Promise<void> {
  const payload: StaticConnectionEventDeliveryInput = {
    kind: "static-connection-event",
    connectionName: input.connectionName,
    deliveryId: input.deliveryId,
    event: input.event,
    auth: input.auth,
    requestTraceContext: input.requestTraceContext,
    origin: {
      compiledArtifactsSource: input.compiledArtifactsSource,
      deploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || "local",
    },
  };
  await startWorkflowOnCurrentDeployment(subscriptionDeliveryWorkflowReference, [payload]);
}

export async function dispatchStaticConnectionEvent(
  input: StaticConnectionEventDeliveryInput,
  bundle: CompiledBundle,
): Promise<void> {
  const connection = bundle.resolvedAgent.connections.find(
    (candidate) => candidate.connectionName === input.connectionName,
  );
  const staticEvents = connection?.static_events;
  if (connection === undefined || staticEvents === undefined) return;
  const appAuth = connectionAppAuth(connection.connectionName);
  const auth = input.auth === undefined ? appAuth : input.auth;
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
  ctx.setVirtualContext(AuthKey, auth);
  await contextStorage.run(ctx, async () => {
    await withConnectionEventSpan(
      {
        ctx,
        connectionName: connection.connectionName,
        operation: "onEvent",
        deliveryId: input.deliveryId,
        requestTraceContext: input.requestTraceContext,
      },
      async (reference) => {
        const runtime = installedInProcessRuntime();
        if (runtime === undefined && bundle.compiledArtifactsSource.kind === "memory") {
          throw new Error(
            `Static connection webhook "${connection.connectionName}" requires an active in-process runtime for memory-backed agents.`,
          );
        }
        const dispatchers = createConnectionEventDispatchers({
          runtime:
            runtime ??
            createWorkflowRuntime({ compiledArtifactsSource: bundle.compiledArtifactsSource }),
          channels: bundle.resolvedAgent.channels,
          connectionName: connection.connectionName,
          deliveryId: input.deliveryId,
          requestTraceContext: reference,
        });
        await staticEvents.callbacks.onEvent({
          connectionName: connection.connectionName,
          deliveryId: input.deliveryId,
          auth,
          appAuth,
          to: dispatchers.to,
          attachSession: dispatchers.attachSession,
          event: input.event,
        });
      },
    );
  });
}
