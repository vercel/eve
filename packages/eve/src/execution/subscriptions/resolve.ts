import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { CompiledBundle } from "#execution/session/runtime-context-keys.js";
import { checkEventInput, readEventCatalog } from "#execution/subscriptions/event-definitions.js";
import { channelEventKey } from "#execution/subscriptions/keys.js";
import type { SubscriptionOwners } from "#execution/subscriptions/owners.js";
import {
  toSubscriptionRuntimeTarget,
  type SubscriptionRuntimeTarget,
} from "#execution/subscriptions/runtime-target.js";
import type { SubscriptionOccurrence } from "#execution/subscriptions/state.js";
import { SCOPE_RESOLUTION } from "#shared/channel-subscriptions.js";
import { parseJsonObject } from "#shared/json.js";

export async function resolveChannelScopes(
  owners: Pick<SubscriptionOwners, "emit">,
  targetOrBundle: SubscriptionRuntimeTarget | CompiledBundle,
  channelName: string,
  occurrence: SubscriptionOccurrence,
  source?: RuntimeCompiledArtifactsSource,
): Promise<boolean> {
  const { resolveEvent, id } = occurrence;
  const target = toSubscriptionRuntimeTarget(targetOrBundle);
  const catalog = target.channels.find((channel) => channel.name === channelName)?.definition
    ?.catalog;
  if (!catalog || !resolveEvent) return false;
  const definition = (await readEventCatalog(catalog)).find((event) => event.name === resolveEvent);
  const resolver = definition?.[SCOPE_RESOLUTION];
  if (!definition || !resolver) return false;
  const { scopes, data } = await resolver.resolve(parseJsonObject(occurrence.data));
  if (!scopes.length) return false;
  const keys = await Promise.all(
    scopes.map(async (scope) =>
      channelEventKey(resolveEvent, await checkEventInput(definition, scope), source?.agentId),
    ),
  );
  return owners.emit(channelName, keys, { id, data }, source);
}
