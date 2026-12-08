import {
  createCrossChannelToFn,
  toCrossChannelTargets,
  type CrossChannelToFn,
} from "#channel/cross-channel-receive.js";
import { canonicalJson, createDeliveryKeyGenerator } from "#channel/delivery-key.js";
import { CONNECTION_EVENT_CHANNEL_KIND } from "#channel/delivery-metadata.js";
import { createAttachSessionFn, type Session } from "#channel/session.js";
import type { Runtime, SessionAuthContext, SessionTraceSeed } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { installedInProcessRuntime } from "#execution/hosts.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { createEmitChannelEventFn } from "#runtime/subscriptions/emit.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import type { WebhookSourceRef } from "#runtime/webhooks/types.js";
import type { EmitChannelEventFn } from "#shared/channel-subscriptions.js";
import type { EventOccurrence, WebhookHandleFn } from "#shared/webhook-events.js";
import { withConnectionEventSpan } from "#tracing/eve/connection-events.js";

export function webhookAppAuth(sourceName: string): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "webhook",
    principalId: sourceName,
    principalType: "service",
  };
}

export function createWebhookDispatchers(input: {
  readonly runtime: Runtime;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly sourceKey: string;
  readonly sourceName: string;
  readonly occurrenceId: string;
  readonly requestTraceContext?: SessionTraceSeed;
}): { readonly to: CrossChannelToFn; readonly attachSession: (sessionId: string) => Session } {
  const { runtime, channels, sourceKey, sourceName, occurrenceId, requestTraceContext } = input;
  const acceptedDeploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim() || undefined;
  const rawTo = createCrossChannelToFn(runtime, toCrossChannelTargets(channels), {
    acceptedDeploymentId,
    requestId: occurrenceId,
    requestTraceContext,
  });
  const rawAttach = createAttachSessionFn(runtime, {
    acceptedDeploymentId,
    turnPolicy: "queue",
    channelKind: CONNECTION_EVENT_CHANNEL_KIND,
    channelName: sourceName,
    requestId: occurrenceId,
    requestTraceContext,
  });
  const nextKey = createDeliveryKeyGenerator("eve-webhook", [sourceKey, occurrenceId]);

  const to: CrossChannelToFn = (channel, target) => {
    const handle = rawTo(channel, target);
    const channelName =
      channels.find((candidate) => candidate.definition === (channel as unknown))?.name ?? "";
    const targetScope = `channel:${channelName}:${canonicalJson(target)}`;
    return {
      send(message, options) {
        return handle.send(message, {
          ...options,
          idempotencyKey: options.idempotencyKey ?? nextKey(targetScope),
        });
      },
    };
  };

  const attachSession = (sessionId: string): Session => {
    const session = rawAttach(sessionId);
    const targetScope = `session:${sessionId}`;
    return {
      ...session,
      send(message, options) {
        return session.send(message, {
          ...options,
          idempotencyKey: options.idempotencyKey ?? nextKey(targetScope),
        });
      },
    };
  };

  return { to, attachSession };
}

function resolveWebhookHandler(
  bundle: CompiledBundle,
  source: WebhookSourceRef,
): { readonly handle: WebhookHandleFn; readonly emit?: EmitChannelEventFn } | undefined {
  if (source.kind === "channel") {
    const channel = bundle.resolvedAgent.channels.find(
      (candidate) => candidate.name === source.name,
    );
    const handle = channel?.definition?.webhookHandlers?.get(source.routePath);
    if (handle === undefined) return undefined;
    const catalog = channel?.definition?.catalog;
    const emit =
      catalog === undefined
        ? undefined
        : createEmitChannelEventFn(source.name, catalog, () => bundle.compiledArtifactsSource);
    return emit === undefined ? { handle } : { handle, emit };
  }
  const connection = bundle.resolvedAgent.connections.find(
    (candidate) => candidate.connectionName === source.name,
  );
  const webhooks = connection?.experimental_webhooks;
  if (webhooks === undefined) return undefined;
  const catalog = webhooks.subscriptions?.catalog;
  const emit =
    catalog === undefined
      ? undefined
      : createEmitChannelEventFn(source.name, catalog, () => bundle.compiledArtifactsSource);
  return emit === undefined ? { handle: webhooks.handle } : { handle: webhooks.handle, emit };
}

export async function dispatchWebhookOccurrence(
  input: {
    readonly source: WebhookSourceRef;
    readonly occurrence: EventOccurrence;
    readonly requestTraceContext?: SessionTraceSeed;
  },
  bundle: CompiledBundle,
): Promise<void> {
  const resolved = resolveWebhookHandler(bundle, input.source);
  if (resolved === undefined) return;
  const appAuth = webhookAppAuth(input.source.name);
  const auth = input.occurrence.auth === undefined ? appAuth : input.occurrence.auth;
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
  ctx.setVirtualContext(AuthKey, auth);
  await contextStorage.run(ctx, async () => {
    await withConnectionEventSpan(
      {
        ctx,
        connectionName: input.source.name,
        operation: "onEvent",
        deliveryId: input.occurrence.id,
        requestTraceContext: input.requestTraceContext,
      },
      async (reference) => {
        const runtime = installedInProcessRuntime();
        if (runtime === undefined && bundle.compiledArtifactsSource.kind === "memory") {
          throw new Error(
            `Webhook "${input.source.name}" requires an active in-process runtime for memory-backed agents.`,
          );
        }
        const sourceKey =
          input.source.kind === "channel"
            ? `channel:${input.source.name}:${input.source.routePath}`
            : `connection:${input.source.name}`;
        const dispatchers = createWebhookDispatchers({
          runtime:
            runtime ??
            createWorkflowRuntime({ compiledArtifactsSource: bundle.compiledArtifactsSource }),
          channels: bundle.resolvedAgent.channels,
          sourceKey,
          sourceName: input.source.name,
          occurrenceId: input.occurrence.id,
          requestTraceContext: reference,
        });
        const handleCtx: {
          sourceName: string;
          occurrence: EventOccurrence;
          auth: SessionAuthContext | null;
          appAuth: SessionAuthContext;
          to: CrossChannelToFn;
          attachSession: (sessionId: string) => Session;
          emit?: EmitChannelEventFn;
        } = {
          sourceName: input.source.name,
          occurrence: input.occurrence,
          auth,
          appAuth,
          to: dispatchers.to,
          attachSession: dispatchers.attachSession,
        };
        if (resolved.emit !== undefined) handleCtx.emit = resolved.emit;
        await resolved.handle(handleCtx);
      },
    );
  });
}
