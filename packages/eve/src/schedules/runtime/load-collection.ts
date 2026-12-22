import type { DynamicSchedulesDefinition } from "#schedules/subscription.js";
import type { AgentNodeBundle } from "#compiler/resolve/graph.js";
import { declared } from "#compiler/types.js";

export class ScheduleCollectionNotDeployedError extends Error {}

export async function loadScheduleCollectionDefinition(
  bundle: Pick<AgentNodeBundle, "resolvedAgent">,
  collection: string,
  options: { readonly providerKind?: string } = {},
): Promise<DynamicSchedulesDefinition<unknown>> {
  const live = declared(bundle.resolvedAgent, "schedules").find(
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
