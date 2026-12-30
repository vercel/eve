import { installedDurableHost } from "#execution/hosts.js";
import type { SubscriptionOwners } from "#execution/subscriptions/owners.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import {
  SCOPE_RESOLUTION,
  type ChannelSubscriptionsDefinition,
  type EmitChannelEventFn,
} from "#shared/channel-subscriptions.js";

export function createEmitChannelEventFn(
  channelName: string,
  catalog: ChannelSubscriptionsDefinition["catalog"] | undefined,
  compiledArtifactsSource?: () => RuntimeCompiledArtifactsSource,
): EmitChannelEventFn {
  return async (event, input, occurrence) => {
    const [
      { checkEventInput, closestEventsHint, readEventCatalog },
      { channelEventKey, resolutionKey },
      { legacyHostedChannelEventKey, legacyHostedResolutionKey, scopeLegacySubscriptionEventId },
    ] = await Promise.all([
      import("#execution/subscriptions/event-definitions.js"),
      import("#execution/subscriptions/keys.js"),
      import("#backcompat/pre-1-28-hosted-agent/index.js"),
    ]);
    const events = catalog === undefined ? [] : await readEventCatalog(catalog);
    const definition = events.find((candidate) => candidate.name === event);
    if (definition === undefined)
      throw new Error(
        `Channel "${channelName}" does not declare the event "${event}", so nobody could subscribe to it.${closestEventsHint(event, events)}`,
      );
    const scopes = await Promise.all(
      (Array.isArray(input) ? input : [input]).map((one) => checkEventInput(definition, one)),
    );
    const owners =
      ((globalThis as Record<PropertyKey, unknown>)[Symbol.for("eve.in-process-subscriptions")] as
        | SubscriptionOwners
        | undefined) ?? installedDurableHost()?.subscriptions;
    if (owners === undefined)
      throw new Error("Subscriptions are not supported on this host. Run from a deployed agent.");
    const source = compiledArtifactsSource?.();
    const { id, data } = occurrence;
    const primaryDelivered = await owners.emit(
      channelName,
      scopes.map((scope) => channelEventKey(event, scope, source?.agentId)),
      { id, data },
      source,
    );
    const legacyKeys = scopes
      .map((scope) => legacyHostedChannelEventKey(event, scope, source))
      .filter((key): key is string => key !== undefined);
    const legacyDelivered =
      legacyKeys.length > 0 && source?.agentId !== undefined
        ? await owners.emit(
            channelName,
            legacyKeys,
            { id: scopeLegacySubscriptionEventId(id, source.agentId), data },
            source,
          )
        : false;
    const delivered = primaryDelivered || legacyDelivered;
    const resolution = definition[SCOPE_RESOLUTION];
    if (!resolution) return delivered;
    for (const scope of scopes) {
      const group = resolution.group(scope, "emit");
      if (group) {
        const queued = await owners.emit(
          channelName,
          [resolutionKey(event, group, source?.agentId)],
          { id, data, resolveEvent: event },
          source,
        );
        if (queued) return true;
        const legacyKey = legacyHostedResolutionKey(event, group, source);
        if (legacyKey !== undefined) {
          const legacyQueued = await owners.emit(
            channelName,
            [legacyKey],
            { id, data, resolveEvent: event },
            source,
          );
          return delivered || legacyQueued;
        }
        return delivered;
      }
    }
    return delivered;
  };
}
