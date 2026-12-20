import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";

export class ScheduleCollectionNotDeployedError extends Error {}

export async function loadScheduleCollectionDefinition(
  agentConfig: RuntimeAgentDefinition | undefined,
  collection: string,
  options: { readonly providerKind?: string } = {},
): Promise<DynamicSchedulesDefinition<unknown>> {
  const collections = resolveInlineScheduleCollections(
    agentConfig?.schedules,
    agentConfig?.name ?? agentConfig?.id ?? "agent",
  );
  const live = collections.find(
    (item) =>
      item.name === collection &&
      (options.providerKind === undefined ||
        item.definition.provider.kind === options.providerKind),
  );
  if (live !== undefined) {
    return live.definition as DynamicSchedulesDefinition<unknown>;
  }
  throw new ScheduleCollectionNotDeployedError(
    `Schedule collection "${collection}" is not deployed by this agent.`,
  );
}
