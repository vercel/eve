import { randomUUID } from "node:crypto";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { openIdempotencyKey } from "#execution/subscriptions/keys.js";
import type { SubscriptionOwners } from "#execution/subscriptions/owners.js";
import { resolveChannelScopes } from "#execution/subscriptions/resolve.js";
import {
  SubscriptionRuntimeTargetKey,
  type SubscriptionRuntimeTarget,
} from "#execution/subscriptions/runtime-target.js";
import { subscriptionSource } from "#execution/subscriptions/sources/index.js";
import {
  sourceRef,
  type OpenedSubscription,
  type SubscriptionBinding,
  type SubscriptionOccurrence,
} from "#execution/subscriptions/state.js";

interface ActiveEntry {
  readonly binding: SubscriptionBinding;
  readonly opened: OpenedSubscription;
  readonly target: SubscriptionRuntimeTarget;
  cancelTimer?: () => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function createSubscriptionTimers() {
  const handles = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;

  const schedule = (atMs: number, run: () => void): (() => void) => {
    let active: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (disposed) return;
      const delay = Math.max(0, atMs - Date.now());
      const step = Math.min(delay, MAX_TIMEOUT_MS);
      active = setTimeout(() => {
        if (active !== undefined) handles.delete(active);
        active = undefined;
        if (disposed) return;
        if (Date.now() < atMs) arm();
        else run();
      }, step);
      active.unref?.();
      handles.add(active);
    };
    arm();
    return () => {
      if (active !== undefined) {
        clearTimeout(active);
        handles.delete(active);
        active = undefined;
      }
    };
  };

  return {
    dispose() {
      disposed = true;
      for (const handle of handles) clearTimeout(handle);
      handles.clear();
    },
    schedule,
  };
}

const channelKey = (channelName: string, key: string) => `${channelName}\0${key}`;

function channelKeys(entry: ActiveEntry): readonly string[] {
  const { source } = entry.binding;
  if (source.kind !== "channel") return [];
  return source.resolutionKey ? [entry.opened.key, source.resolutionKey] : [entry.opened.key];
}

function makeContext(
  binding: SubscriptionBinding,
  target: SubscriptionRuntimeTarget,
): ContextContainer {
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SubscriptionRuntimeTargetKey, target);
  if (target.sessionAgent !== undefined) {
    ctx.setVirtualContext(SessionAgentKey, target.sessionAgent);
  }
  ctx.setVirtualContext(AuthKey, binding.auth);
  return ctx;
}

export function createInProcessSubscriptionOwners(): {
  readonly owners: SubscriptionOwners & { retireSession(sessionId: string): Promise<void> };
  readonly close: () => void;
} {
  const entries = new Map<string, ActiveEntry>();
  const byChannelKey = new Map<string, Set<string>>();
  const timers = createSubscriptionTimers();

  const removeEntry = (bindingId: string): ActiveEntry | undefined => {
    const entry = entries.get(bindingId);
    if (entry === undefined) return undefined;
    entries.delete(bindingId);
    entry.cancelTimer?.();
    if (entry.binding.source.kind === "channel") {
      for (const key of channelKeys(entry)) {
        const idx = channelKey(entry.binding.source.name, key);
        const ids = byChannelKey.get(idx);
        ids?.delete(bindingId);
        if (ids?.size === 0) byChannelKey.delete(idx);
      }
    }
    return entry;
  };

  const deliverToEntry = async (
    entry: ActiveEntry,
    occurrence: SubscriptionOccurrence,
    source: Parameters<SubscriptionOwners["emit"]>[3],
  ): Promise<void> => {
    const ctx = makeContext(entry.binding, entry.target);
    await contextStorage.run(ctx, () =>
      subscriptionSource(entry.binding.source.kind).deliver({
        binding: entry.binding,
        ctx,
        event: {
          ...occurrence,
          origin: { compiledArtifactsSource: source, deploymentId: "in-process" },
        },
      }),
    );
  };

  const owners: SubscriptionOwners = {
    async deliver(bindingId, from, occurrence, source) {
      const entry = entries.get(bindingId);
      if (entry === undefined) return false;
      const owner = sourceRef(entry.binding.source);
      if (owner.kind !== from.kind || owner.name !== from.name) return false;
      await deliverToEntry(entry, occurrence, source);
      return true;
    },
    async emit(channelName, keys, occurrence, source) {
      if (occurrence.resolveEvent !== undefined) {
        const key = keys[0];
        if (!key) return false;
        const id = byChannelKey.get(channelKey(channelName, key))?.values().next().value;
        const entry = id && entries.get(id);
        if (!entry) return false;
        return resolveChannelScopes(owners, entry.target, channelName, occurrence, source);
      }
      const ids = new Set(
        keys.flatMap((key) => [...(byChannelKey.get(channelKey(channelName, key)) ?? [])]),
      );
      const matched = [...ids]
        .map((id) => entries.get(id))
        .filter((e): e is ActiveEntry => e !== undefined);
      for (const entry of matched) await deliverToEntry(entry, occurrence, source);
      return matched.length > 0;
    },
    async find(bindingId) {
      const entry = entries.get(bindingId);
      return entry === undefined ? undefined : { binding: entry.binding, opened: entry.opened };
    },
    async retire(bindingId) {
      const entry = removeEntry(bindingId);
      if (entry === undefined) return false;
      const ctx = makeContext(entry.binding, entry.target);
      await contextStorage.run(ctx, () =>
        subscriptionSource(entry.binding.source.kind).close({
          binding: entry.binding,
          ctx,
          opened: entry.opened,
        }),
      );
      return true;
    },
    async start(binding, target) {
      const existing = entries.get(binding.id);
      if (existing !== undefined) return existing.opened;
      const ctx = makeContext(binding, target);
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
      const entry: ActiveEntry = { binding, opened: outcome.opened, target };
      entries.set(binding.id, entry);
      if (outcome.opened.expiresAt !== null) {
        entry.cancelTimer = timers.schedule(Date.parse(outcome.opened.expiresAt), () => {
          void owners.retire(binding.id);
        });
      }
      for (const key of channelKeys(entry)) {
        const idx = channelKey(binding.source.name, key);
        let ids = byChannelKey.get(idx);
        if (ids === undefined) byChannelKey.set(idx, (ids = new Set()));
        ids.add(binding.id);
      }
      return outcome.opened;
    },
  };

  return {
    close() {
      timers.dispose();
      entries.clear();
      byChannelKey.clear();
    },
    owners: Object.assign(owners, {
      async retireSession(sessionId: string) {
        const ids = [...entries.values()]
          .filter((e) => e.binding.sessionId === sessionId)
          .map((e) => e.binding.id);
        await Promise.all(ids.map((id) => owners.retire(id)));
      },
    }),
  };
}
