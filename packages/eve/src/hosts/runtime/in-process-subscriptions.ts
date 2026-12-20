import { randomUUID } from "node:crypto";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { SessionAgentKey, type CompiledBundle } from "#execution/session/runtime-context-keys.js";
import { openIdempotencyKey } from "#execution/subscriptions/keys.js";
import type { SubscriptionOwners } from "#execution/subscriptions/owners.js";
import { resolveChannelScopes } from "#execution/subscriptions/resolve.js";
import {
  SubscriptionRuntimeTargetKey,
  toSubscriptionRuntimeTarget,
  type SubscriptionRuntimeTarget,
} from "#execution/subscriptions/runtime-target.js";
import { subscriptionSource } from "#execution/subscriptions/sources/index.js";
import {
  sourceRef,
  type OpenedSubscription,
  type SubscriptionBinding,
  type SubscriptionOccurrence,
} from "#execution/subscriptions/state.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

type Entry = {
  readonly binding: SubscriptionBinding;
  readonly target: SubscriptionRuntimeTarget;
  readonly opened: OpenedSubscription;
  timer?: ReturnType<typeof setTimeout>;
};

const withCtx = <T>(
  binding: SubscriptionBinding,
  target: SubscriptionRuntimeTarget,
  fn: (ctx: ContextContainer) => T,
): T => {
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SubscriptionRuntimeTargetKey, target);
  if (target.sessionAgent !== undefined) {
    ctx.setVirtualContext(SessionAgentKey, target.sessionAgent);
  }
  ctx.setVirtualContext(AuthKey, binding.auth);
  return contextStorage.run(ctx, () => fn(ctx));
};

function scheduleExpiry(entry: Entry, deadlineMs: number, onExpire: () => void): void {
  const remaining = Math.max(0, deadlineMs - Date.now());
  entry.timer = setTimeout(
    () => {
      if (Date.now() < deadlineMs) {
        scheduleExpiry(entry, deadlineMs, onExpire);
        return;
      }
      onExpire();
    },
    Math.min(remaining, MAX_TIMEOUT_MS),
  );
  entry.timer.unref?.();
}

export function createInProcessSubscriptionOwners(): {
  readonly owners: SubscriptionOwners & { retireSession(sessionId: string): Promise<void> };
  readonly close: () => void;
} {
  const entries = new Map<string, Entry>();
  const deliver = (
    e: Entry,
    occ: SubscriptionOccurrence,
    source?: Parameters<SubscriptionOwners["emit"]>[3],
  ) =>
    withCtx(e.binding, e.target, (ctx) =>
      subscriptionSource(e.binding.source.kind).deliver({
        binding: e.binding,
        ctx,
        event: {
          ...occ,
          origin: {
            ...(source !== undefined && { compiledArtifactsSource: source }),
            deploymentId: "in-process",
          },
        },
      }),
    );

  const owners: SubscriptionOwners & { retireSession(sessionId: string): Promise<void> } = {
    async deliver(id, from, occ, source) {
      const e = entries.get(id);
      const ref = e ? sourceRef(e.binding.source) : undefined;
      if (!e || ref?.kind !== from.kind || ref.name !== from.name) return false;
      await deliver(e, occ, source);
      return true;
    },
    async emit(channelName, keys, occ, source) {
      const keySet = new Set(keys);
      const matched = [...entries.values()].filter(
        (e) =>
          e.binding.source.kind === "channel" &&
          e.binding.source.name === channelName &&
          (keySet.has(e.opened.key) ||
            (e.binding.source.resolutionKey !== undefined &&
              keySet.has(e.binding.source.resolutionKey))),
      );
      if (occ.resolveEvent !== undefined)
        return matched[0]
          ? resolveChannelScopes(owners, matched[0].target, channelName, occ, source)
          : false;
      for (const e of matched) await deliver(e, occ, source);
      return matched.length > 0;
    },
    find: async (id) => {
      const e = entries.get(id);
      return e && { binding: e.binding, opened: e.opened };
    },
    async retire(id) {
      const e = entries.get(id);
      if (!e) return false;
      entries.delete(id);
      if (e.timer) clearTimeout(e.timer);
      await withCtx(e.binding, e.target, (ctx) =>
        subscriptionSource(e.binding.source.kind).close({
          binding: e.binding,
          ctx,
          opened: e.opened,
        }),
      );
      return true;
    },
    retireSession: async (sid) =>
      void (await Promise.all(
        [...entries.values()]
          .filter((e) => e.binding.sessionId === sid)
          .map((e) => owners.retire(e.binding.id)),
      )),
    async start(binding, targetOrBundle: SubscriptionRuntimeTarget | CompiledBundle) {
      const existing = entries.get(binding.id);
      if (existing) return existing.opened;
      const target = toSubscriptionRuntimeTarget(targetOrBundle);
      const out = await withCtx(binding, target, (ctx) =>
        subscriptionSource(binding.source.kind).open({
          binding,
          ctx,
          idempotencyKey: openIdempotencyKey(binding.id, randomUUID()),
        }),
      );
      if ("error" in out) throw Object.assign(new Error(out.error), { status: out.status });
      const e: Entry = { binding, opened: out.opened, target };
      entries.set(binding.id, e);
      if (out.opened.expiresAt !== null) {
        scheduleExpiry(e, Date.parse(out.opened.expiresAt), () => void owners.retire(binding.id));
      }
      return out.opened;
    },
  };

  return {
    close() {
      for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
      entries.clear();
    },
    owners,
  };
}
