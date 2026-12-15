import { installedDurableHost } from "#execution/hosts.js";
import type { SubscriptionOwners } from "#runtime/subscriptions/owners.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type {
  ChannelSubscriptionsDefinition,
  EmitChannelEventFn,
} from "#shared/channel-subscriptions.js";

export function createEmitChannelEventFn(
  channelName: string,
  catalog: ChannelSubscriptionsDefinition["catalog"] | undefined,
  compiledArtifactsSource: () => RuntimeCompiledArtifactsSource,
): EmitChannelEventFn {
  return async (event, input, occurrence) => {
    const [{ checkEventInput, closestEventsHint, readEventCatalog }, { channelEventKey }] =
      await Promise.all([
        import("#runtime/subscriptions/event-definitions.js"),
        import("#runtime/subscriptions/keys.js"),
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
      installedDurableHost()?.subscriptions ??
      ((globalThis as Record<PropertyKey, unknown>)[Symbol.for("eve.in-process-subscriptions")] as
        | SubscriptionOwners
        | undefined);
    if (owners === undefined)
      throw new Error("Subscriptions are not supported on this host. Run from a deployed agent.");
    const source = compiledArtifactsSource();
    return owners.emit(
      channelName,
      scopes.map((scope) => channelEventKey(event, scope, source.agentId)),
      occurrence,
      source,
    );
  };
}
