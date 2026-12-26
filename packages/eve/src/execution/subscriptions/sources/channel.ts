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
import type { ChannelEvent, ChannelSubscription } from "#shared/channel-subscriptions.js";
import { parseJsonObject } from "#shared/json.js";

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
    if (decision === null) return;
    if (typeof decision === "object" && decision.retire === true) return retire(binding.id);
    if (typeof decision !== "string" || decision === "")
      throw new Error(
        `The "${source.name}" channel's onEvent must return a message or null or { retire: true }, not ${decision === "" ? "an empty string" : typeof decision}.`,
      );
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
      await attach(binding.sessionId).send(decision, {
        auth: binding.auth,
        turnPolicy: "queue",
        idempotencyKey: deliveryIdempotencyKey(binding.id, event.id),
      });
    } catch (error) {
      if (!SessionNotActiveError.is(error) || error.retryable) throw error;
      await retire(binding.id);
    }
  },
};
