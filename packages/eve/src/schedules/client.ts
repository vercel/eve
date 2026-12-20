import { normalizeInstrumentationChannelKind } from "#shared/instrumentation-channel-kind.js";
import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import { type AlsContext, loadContext } from "#context/container.js";
import { normalizeScheduleCollectionDefinition } from "#internal/authored-definition/schedule-collection.js";
import { declared } from "#compiler/types.js";
import { compiledBundleOf } from "#execution/session/session-agent-key.js";
import { readScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import {
  AuthKey,
  InitiatorAuthKey,
  SessionIdKey,
  ContinuationTokenKey,
  ChannelInstrumentationKey,
  SteeredByKey,
} from "#context/keys.js";
import type { DefinedDynamicSchedules, ScheduleClient } from "#schedules/subscription.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import { namedScopeDefinition } from "#schedules/runtime/named-scope.js";
import {
  createScheduleCollectionClient,
  type ScheduleCollectionClient,
} from "#schedules/runtime/collection-client.js";

/**
 * Binds a dynamic schedules definition to a client whose scope is authorized on every operation.
 * A definition with named `scopes` takes the one to act in as `options.scope`.
 */
export async function schedules<TPayload, TPrepared = TPayload>(
  collection: DefinedDynamicSchedules<TPayload, StandardSchemaV1<unknown, TPayload>, TPrepared>,
  options: { readonly scope?: string } = {},
): Promise<ScheduleClient<TPayload>> {
  if (collection.scopes === undefined) {
    if (options.scope !== undefined)
      throw new Error(
        `schedules(): this definition declares no "scopes", so it takes no scope "${options.scope}".`,
      );
    return await bindScheduleCollection(collection);
  }
  if (options.scope === undefined)
    throw new Error(
      `schedules(): this definition declares scopes; pass one as { scope }: ${Object.keys(collection.scopes).join(", ")}.`,
    );
  return await bindScheduleCollection(
    namedScopeDefinition(collection, options.scope) as typeof collection,
  );
}

export async function bindScheduleCollection<TPayload, TPrepared = TPayload>(
  collection: DefinedDynamicSchedules<TPayload, StandardSchemaV1<unknown, TPayload>, TPrepared>,
  ctx: AlsContext = loadContext(),
): Promise<ScheduleCollectionClient<TPayload, TPrepared>> {
  const resolvedAgent = compiledBundleOf(ctx)?.resolvedAgent;
  const owner =
    resolvedAgent &&
    declared(resolvedAgent, "schedules").find((entry) => entry.definition === collection);
  const identity = readScheduleCollectionSource(
    collection,
    owner?.application ?? resolvedAgent?.config?.name,
  );
  if (identity === undefined)
    throw new Error(
      "schedules(): argument must be a defineDynamicSchedules() definition exported from a module in agent/schedules/.",
    );
  const definition = normalizeScheduleCollectionDefinition(
    collection,
    `Invalid dynamic schedules definition ${identity.logicalPath}.`,
  ) as DefinedDynamicSchedules<TPayload, StandardSchemaV1<unknown, TPayload>, TPrepared>;
  const steeredBy = ctx.get(SteeredByKey);
  return createScheduleCollectionClient(definition, {
    abortSignal: new AbortController().signal,
    ctx,
    session: {
      id: ctx.get(SessionIdKey) ?? "",
      schedule: readSessionSchedule(ctx),
      auth: {
        current: ctx.get(AuthKey) ?? null,
        initiator: ctx.get(InitiatorAuthKey) ?? null,
        ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
      },
    },
    channel: {
      kind: normalizeInstrumentationChannelKind(ctx.get(ChannelInstrumentationKey)?.kind),
      continuationToken: ctx.get(ContinuationTokenKey),
      metadata: ctx.get(ChannelInstrumentationKey)?.metadata ?? {},
    },
    application: identity.application,
    collection: identity.collection,
  });
}
