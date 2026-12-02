import { randomUUID } from "node:crypto";

import { SUBSCRIPTION_CHANNEL_KIND } from "#channel/delivery-metadata.js";
import { createAttachSessionFn } from "#channel/session.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type { Runtime } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { serializeDurableCompiledArtifactsSource } from "#runtime/durable-compiled-artifacts-source.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { SessionAgentKey, type CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { deliveryIdempotencyKey, openIdempotencyKey } from "#runtime/subscriptions/keys.js";
import type { SubscriptionOwners } from "#runtime/subscriptions/owners.js";
import { subscriptionSource } from "#runtime/subscriptions/sources/index.js";
import {
  sourceRef,
  type ChannelSubscriptionSource,
  type OpenedSubscription,
  type SubscriptionBinding,
  type SubscriptionEvent,
  type SubscriptionOccurrence,
  type SubscriptionSourceRef,
} from "#runtime/subscriptions/state.js";
import type { ChannelEvent, ChannelSubscription } from "#shared/channel-subscriptions.js";
import { parseJsonObject } from "#shared/json.js";

interface ActiveSubscriptionEntry {
  readonly binding: SubscriptionBinding;
  readonly bundle: CompiledBundle;
  readonly opened: OpenedSubscription;
  timer?: ReturnType<typeof setTimeout>;
}

function channelKeyIndex(channelName: string, key: string): string {
  return `${channelName}\0${key}`;
}

function makeContext(binding: SubscriptionBinding, bundle: CompiledBundle): ContextContainer {
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
  ctx.setVirtualContext(AuthKey, binding.auth);
  return ctx;
}

export function createInProcessSubscriptionOwners(input: { readonly runtime: Runtime }): {
  readonly owners: SubscriptionOwners;
  readonly close: () => void;
} {
  const entries = new Map<string, ActiveSubscriptionEntry>();
  const byChannelKey = new Map<string, Set<string>>();

  const removeEntry = (bindingId: string): ActiveSubscriptionEntry | undefined => {
    const entry = entries.get(bindingId);
    if (entry === undefined) return undefined;
    entries.delete(bindingId);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.binding.source.kind === "channel") {
      const idx = channelKeyIndex(entry.binding.source.name, entry.opened.key);
      const ids = byChannelKey.get(idx);
      if (ids !== undefined) {
        ids.delete(bindingId);
        if (ids.size === 0) byChannelKey.delete(idx);
      }
    }
    return entry;
  };

  const deliverToEntry = async (
    entry: ActiveSubscriptionEntry,
    occurrence: SubscriptionOccurrence,
    source: Parameters<SubscriptionOwners["emit"]>[3],
  ): Promise<void> => {
    const { binding, bundle } = entry;
    const event: SubscriptionEvent = {
      ...occurrence,
      origin: {
        compiledArtifactsSource: serializeDurableCompiledArtifactsSource(source),
        deploymentId: "in-process",
      },
    };
    if (binding.source.kind === "channel") {
      const channelSource: ChannelSubscriptionSource = binding.source;
      const onEvent = bundle.resolvedAgent.channels.find(
        (channel) => channel.name === channelSource.name,
      )?.definition?.onEvent;
      if (onEvent === undefined) return;
      const channelEvent: ChannelEvent = {
        data: parseJsonObject(event.data),
        id: event.id,
        name: channelSource.event,
      };
      const subscription: ChannelSubscription = {
        channelName: channelSource.name,
        event: channelSource.event,
        id: binding.id,
        input: channelSource.input,
      };
      const decision = await contextStorage.run(makeContext(binding, entry.bundle), () =>
        onEvent({
          auth: binding.auth,
          event: channelEvent,
          sessionId: binding.sessionId,
          subscription,
        }),
      );
      if (decision === null) return;
      if (typeof decision !== "string" || decision === "") {
        throw new Error(
          `The "${channelSource.name}" channel's onEvent must return a message or null, not ${decision === "" ? "an empty string" : typeof decision}.`,
        );
      }
      const attach = createAttachSessionFn(input.runtime, {
        channelKind: SUBSCRIPTION_CHANNEL_KIND,
        channelName: channelSource.name,
        requestId: event.id,
        turnPolicy: "queue",
      });
      try {
        await attach(binding.sessionId).send(decision, {
          auth: binding.auth,
          idempotencyKey: deliveryIdempotencyKey(binding.id, event.id),
          turnPolicy: "queue",
        });
      } catch (error) {
        if (!SessionNotActiveError.is(error) || error.retryable) throw error;
        await owners.retire(binding.id);
      }
      return;
    }
    const ctx = makeContext(binding, bundle);
    await contextStorage.run(ctx, () =>
      subscriptionSource(binding.source.kind).deliver({ binding, ctx, event }),
    );
  };

  const owners: SubscriptionOwners = {
    async deliver(
      bindingId: string,
      from: SubscriptionSourceRef,
      occurrence: SubscriptionOccurrence,
      source,
    ): Promise<boolean> {
      const entry = entries.get(bindingId);
      if (entry === undefined) return false;
      const owner = sourceRef(entry.binding.source);
      if (owner.kind !== from.kind || owner.name !== from.name) return false;
      await deliverToEntry(entry, occurrence, source);
      return true;
    },

    async emit(
      channelName: string,
      key: string,
      occurrence: SubscriptionOccurrence,
      source,
    ): Promise<boolean> {
      const ids = byChannelKey.get(channelKeyIndex(channelName, key));
      if (ids === undefined || ids.size === 0) return false;
      const matched = [...ids]
        .map((id) => entries.get(id))
        .filter((entry): entry is ActiveSubscriptionEntry => entry !== undefined);
      for (const entry of matched) {
        await deliverToEntry(entry, occurrence, source);
      }
      return matched.length > 0;
    },

    async find(bindingId: string) {
      const entry = entries.get(bindingId);
      if (entry === undefined) return undefined;
      return { binding: entry.binding, opened: entry.opened };
    },

    async retire(bindingId: string): Promise<boolean> {
      const entry = removeEntry(bindingId);
      if (entry === undefined) return false;
      const ctx = makeContext(entry.binding, entry.bundle);
      await contextStorage.run(ctx, () =>
        subscriptionSource(entry.binding.source.kind).close({
          binding: entry.binding,
          ctx,
          opened: entry.opened,
        }),
      );
      return true;
    },

    async start(
      binding: SubscriptionBinding,
      bundle: CompiledBundle,
    ): Promise<OpenedSubscription | undefined> {
      const existing = entries.get(binding.id);
      if (existing !== undefined) return existing.opened;
      const ctx = makeContext(binding, bundle);
      const outcome = await contextStorage.run(ctx, () =>
        subscriptionSource(binding.source.kind).open({
          binding,
          ctx,
          idempotencyKey: openIdempotencyKey(binding.id, randomUUID()),
        }),
      );
      if ("error" in outcome) {
        throw Object.assign(new Error(outcome.error), { status: outcome.status });
      }
      const entry: ActiveSubscriptionEntry = {
        binding,
        bundle,
        opened: outcome.opened,
        timer: undefined,
      };
      entries.set(binding.id, entry);
      if (outcome.opened.expiresAt !== null) {
        const expiresAtMs = Date.parse(outcome.opened.expiresAt);
        const MAX_TIMEOUT_MS = 2_147_483_647;
        const scheduleExpiry = (): void => {
          const remaining = expiresAtMs - Date.now();
          if (remaining <= 0) {
            void owners.retire(binding.id);
            return;
          }
          const t = setTimeout(
            remaining > MAX_TIMEOUT_MS ? scheduleExpiry : () => void owners.retire(binding.id),
            Math.min(remaining, MAX_TIMEOUT_MS),
          );
          t.unref?.();
          entry.timer = t;
        };
        scheduleExpiry();
      }
      if (binding.source.kind === "channel") {
        const idx = channelKeyIndex(binding.source.name, outcome.opened.key);
        let ids = byChannelKey.get(idx);
        if (ids === undefined) {
          ids = new Set();
          byChannelKey.set(idx, ids);
        }
        ids.add(binding.id);
      }
      return outcome.opened;
    },
  };

  const ownersWithSessionRetire = Object.assign(owners, {
    async retireSession(sessionId: string): Promise<void> {
      const ids = [...entries.values()]
        .filter((entry) => entry.binding.sessionId === sessionId)
        .map((entry) => entry.binding.id);
      await Promise.all(ids.map((id) => owners.retire(id)));
    },
  });

  return {
    close() {
      for (const entry of entries.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
      }
      entries.clear();
      byChannelKey.clear();
    },
    owners: ownersWithSessionRetire,
  };
}
