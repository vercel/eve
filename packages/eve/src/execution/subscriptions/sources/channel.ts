import { deliveryIdempotencyKey } from "#execution/subscriptions/keys.js";
import { SUBSCRIPTION_CHANNEL_KIND } from "#channel/delivery-metadata.js";
import { createAttachSessionFn } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  activeSessionRuntime,
  installedInProcessRuntime,
  installedSubscriptionOwners,
} from "#execution/hosts.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import {
  resolveSubscriptionTarget,
  type SubscriptionRuntimeTarget,
} from "#execution/subscriptions/runtime-target.js";
import type {
  ChannelSubscriptionSource,
  SubscriptionBinding,
} from "#execution/subscriptions/state.js";
import type { SubscriptionSourceRuntime } from "#execution/subscriptions/sources/types.js";
import { parseTurnMetadataValue } from "#protocol/session-http.js";
import type { ChannelEvent, ChannelSubscription } from "#shared/channel-subscriptions.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

function channelOf(binding: SubscriptionBinding): ChannelSubscriptionSource {
  if (binding.source.kind !== "channel")
    throw new Error(`Expected a channel subscription, got "${binding.source.kind}".`);
  return binding.source;
}

function onEventOf(target: SubscriptionRuntimeTarget, source: ChannelSubscriptionSource) {
  return target.channels.find((channel) => channel.name === source.name)?.definition?.onEvent;
}

function subscriptionOf(binding: SubscriptionBinding): ChannelSubscription {
  const source = channelOf(binding);
  return {
    id: binding.id,
    channelName: source.name,
    event: source.event,
    input: source.input,
  };
}

type ResolvedChannelEventDecision =
  | { readonly kind: "drop" }
  | { readonly kind: "retire" }
  | { readonly kind: "send"; readonly message: string; readonly metadata?: JsonObject };

function invalidDecisionError(channelName: string, received: string): Error {
  return new Error(
    `The "${channelName}" channel's onEvent must return a message, { message, metadata? }, null, or { retire: true }, not ${received}.`,
  );
}

function resolveChannelEventDecision(
  channelName: string,
  decision: unknown,
): ResolvedChannelEventDecision {
  if (decision === null) return { kind: "drop" };
  if (typeof decision === "string") {
    if (decision === "") throw invalidDecisionError(channelName, "an empty string");
    return { kind: "send", message: decision };
  }
  if (typeof decision === "object" && !Array.isArray(decision)) {
    const record = decision as Record<string, unknown>;
    if (record.retire === true) {
      if (record.message !== undefined || record.metadata !== undefined) {
        throw invalidDecisionError(
          channelName,
          "an object combining retire with message or metadata",
        );
      }
      return { kind: "retire" };
    }
    if (typeof record.message === "string" && record.message !== "") {
      if (record.retire !== undefined) {
        throw invalidDecisionError(channelName, "an object with retire and message");
      }
      const parsedMeta = parseTurnMetadataValue(record.metadata);
      if (!parsedMeta.ok) {
        throw new Error(
          `The "${channelName}" channel's onEvent returned invalid metadata: ${parsedMeta.error}`,
        );
      }
      return {
        kind: "send",
        message: record.message,
        ...(parsedMeta.value !== undefined && { metadata: parsedMeta.value }),
      };
    }
    if ("message" in record) {
      throw invalidDecisionError(
        channelName,
        record.message === ""
          ? "an object with an empty message"
          : "an object with a non-string message",
      );
    }
  }
  throw invalidDecisionError(channelName, Array.isArray(decision) ? "an array" : typeof decision);
}

async function retire(bindingId: string): Promise<void> {
  const owners = installedSubscriptionOwners();
  if (owners !== undefined) await owners.retire(bindingId);
  else await workflowRuns.retireSubscriptionOwner(bindingId);
}

export const channelSource: SubscriptionSourceRuntime = {
  async open({ binding }) {
    const { key, ttlMs } = channelOf(binding);
    return {
      opened: {
        key,
        expiresAt: ttlMs === null ? null : new Date(Date.now() + ttlMs).toISOString(),
      },
    };
  },

  async close() {
    return "done";
  },

  async deliver({ ctx, binding, event }) {
    const source = channelOf(binding);
    const target = resolveSubscriptionTarget(ctx);
    const onEvent = onEventOf(target, source);
    if (onEvent === undefined) return;
    const channelEvent: ChannelEvent = {
      id: event.id,
      name: source.event,
      data: parseJsonObject(event.data),
    };
    const decision = await onEvent({
      auth: binding.auth,
      sessionId: binding.sessionId,
      event: channelEvent,
      subscription: subscriptionOf(binding),
    });
    const resolved = resolveChannelEventDecision(source.name, decision);
    if (resolved.kind === "drop") return;
    if (resolved.kind === "retire") return retire(binding.id);
    if (
      installedInProcessRuntime() === undefined &&
      (target.compiledArtifactsSource === undefined ||
        target.compiledArtifactsSource.kind === "memory")
    ) {
      throw new Error(
        `Channel subscription "${source.name}" requires an active in-process runtime for memory-backed agents.`,
      );
    }
    const createRuntime =
      installedInProcessRuntime() === undefined
        ? await workflowRuns.loadCreateRuntime()
        : undefined;
    const attach = createAttachSessionFn(
      activeSessionRuntime({
        compiledArtifactsSource: target.compiledArtifactsSource,
        createRuntime,
      }),
      {
        turnPolicy: "queue",
        channelKind: SUBSCRIPTION_CHANNEL_KIND,
        channelName: source.name,
        requestId: event.id,
      },
    );
    try {
      await attach(binding.sessionId).send(resolved.message, {
        auth: binding.auth,
        turnPolicy: "queue",
        idempotencyKey: deliveryIdempotencyKey(binding.id, event.id),
        ...(resolved.metadata !== undefined && { metadata: resolved.metadata }),
      });
    } catch (error) {
      if (!SessionNotActiveError.is(error) || error.retryable) throw error;
      await retire(binding.id);
    }
  },
};
