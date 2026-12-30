import { randomUUID } from "node:crypto";
import { RetryableError } from "#hosts/workflow/retryable-error.js";
import { SubscriptionRetryError } from "#shared/channel-subscriptions.js";
import { getStepMetadata, getWorkflowMetadata, getWritable } from "@workflow/core";
import { contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import {
  subscriptionDeliveryWorkflowReference,
  subscriptionKeyWorkflowReference,
} from "#hosts/workflow/runtime/workflow-references.js";
import {
  startWorkflowOnCurrentDeployment,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import { createLogger, logError } from "#context/logging.js";
import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import { subscriptionTargetFromAgent } from "#execution/subscriptions/runtime-target.js";
import { findOwnerHook, resumeKey, resumeOwner } from "#hosts/workflow/subscriptions/hooks.js";
import { getSubscriptionKeyIndex } from "#hosts/workflow/subscriptions/key-index.js";
import { isOwnedLegacyHostedSession } from "#backcompat/pre-1-28-hosted-agent/index.js";
import { channelEventKey, openIdempotencyKey } from "#execution/subscriptions/keys.js";
import { bindingContext, emitSubscriptionEvent } from "#hosts/workflow/subscriptions/owner.js";
import { resolveChannelScopes } from "#execution/subscriptions/resolve.js";
import { readFirstPublished } from "#hosts/workflow/subscriptions/published-outcome.js";
import { subscriptionSource } from "#execution/subscriptions/sources/index.js";
import {
  joinAckNamespace,
  SESSION_KEY_SOURCE,
  SUBSCRIPTION_OUTCOME_NAMESPACE,
  type JoinAck,
  type OpenedSubscription,
  type OpenOutcome,
  type SubscriptionBinding,
  type SubscriptionEvent,
  type SubscriptionKeySource,
  type SubscriptionOutcome,
} from "#execution/subscriptions/state.js";

const log = createLogger("runtime.subscriptions");

const MAX_JOIN_ATTEMPTS = 5;
const MAX_JOIN_FORWARDS = 2;

export type SubscriptionDeliveryInput =
  | { readonly binding: SubscriptionBinding; readonly event: SubscriptionEvent }
  | { readonly channelName: string; readonly event: SubscriptionEvent };

export async function openSubscriptionStep(input: {
  readonly binding: SubscriptionBinding;
  readonly serializedContext: Record<string, unknown>;
}): Promise<OpenOutcome> {
  "use step";
  const { binding } = input;
  const idempotencyKey = openIdempotencyKey(binding.id, getWorkflowMetadata().workflowRunId);
  return await subscriptionSource(binding.source.kind).open({
    ctx: await deserializeContext(input.serializedContext),
    binding,
    idempotencyKey,
  });
}

export async function publishOpenOutcomeStep(outcome: OpenOutcome): Promise<void> {
  "use step";
  await publishOutcome(outcome);
}

export async function publishSubscriptionOwnerStep(ownerRunId: string): Promise<void> {
  "use step";
  await publishOutcome({ ownerRunId });
}

export async function joinKeyStep(input: {
  readonly binding: SubscriptionBinding;
  readonly source: SubscriptionKeySource;
  readonly key: string;
}): Promise<void> {
  "use step";
  const { binding, source, key } = input;
  for (let attempt = 0; attempt < MAX_JOIN_ATTEMPTS; attempt++) {
    const ackId = randomUUID();
    const runId =
      (await resumeKey(source, key, { kind: "join", bindingId: binding.id, ackId })) ??
      (
        await startWorkflowOnCurrentDeployment(subscriptionKeyWorkflowReference, [
          { source, key, first: binding.id, ackId },
        ])
      ).runId;
    if (await joined(runId, ackId)) return;
  }
  throw new Error("The subscription's key run kept ending before it accepted the subscription.");
}

async function joined(runId: string, ackId: string): Promise<boolean> {
  let holder = runId;
  for (let hop = 0; hop <= MAX_JOIN_FORWARDS; hop++) {
    const ack = await readFirstPublished<JoinAck>(holder, joinAckNamespace(ackId));
    if (ack.kind !== "value") return false;
    if ("joined" in ack.value) return true;
    holder = ack.value.forwardedTo;
  }
  return false;
}

export async function leaveKeyStep(input: {
  readonly binding: SubscriptionBinding;
  readonly source: SubscriptionKeySource;
  readonly key: string;
}): Promise<void> {
  "use step";
  await resumeKey(input.source, input.key, {
    kind: "leave",
    bindingId: input.binding.id,
  });
}

export async function indexKeyStep(token: string): Promise<void> {
  "use step";
  await getSubscriptionKeyIndex()?.add(token);
}

export async function unindexKeyStep(token: string): Promise<void> {
  "use step";
  try {
    await getSubscriptionKeyIndex()?.remove(token);
  } catch (error) {
    logError(log, "The subscription key index could not drop a closed key", error);
  }
}

export async function acknowledgeJoinStep(ackId: string): Promise<void> {
  "use step";
  await publishTo(joinAckNamespace(ackId), { joined: true } satisfies JoinAck);
}

export async function forwardJoinStep(input: {
  readonly source: SubscriptionKeySource;
  readonly key: string;
  readonly bindingId: string;
  readonly ackId: string;
}): Promise<void> {
  "use step";
  const message = { kind: "join", bindingId: input.bindingId, ackId: input.ackId } as const;
  const forwardedTo = await resumeKey(input.source, input.key, message);
  if (forwardedTo === undefined) return;
  await publishTo(joinAckNamespace(input.ackId), { forwardedTo } satisfies JoinAck);
}

async function isDeliveryOwnedByOrigin(
  binding: SubscriptionBinding,
  source: SubscriptionEvent["origin"]["compiledArtifactsSource"],
): Promise<boolean> {
  if (binding.source.kind !== "channel" || source?.agentId === undefined) return true;
  if (
    binding.source.key ===
    channelEventKey(binding.source.event, binding.source.input, source.agentId)
  ) {
    return true;
  }
  return (
    source.legacyAgentNames !== undefined &&
    (await isOwnedLegacyHostedSession(binding.sessionId, source.legacyAgentNames))
  );
}

export async function fanOutEventStep(input: {
  readonly bindingIds: readonly string[];
  readonly event: SubscriptionEvent;
}): Promise<readonly string[]> {
  "use step";
  const originSource = input.event.origin.compiledArtifactsSource;
  const checkLegacyOwnership = originSource?.agentId !== undefined;
  const gone = await Promise.all(
    input.bindingIds.map(async (bindingId) => {
      if (checkLegacyOwnership) {
        const hook = await findOwnerHook(bindingId);
        if (hook === undefined) return bindingId;
        const binding = (await hook.metadata) as Partial<SubscriptionBinding> | undefined;
        if (
          binding?.source !== undefined &&
          typeof binding.sessionId === "string" &&
          !(await isDeliveryOwnedByOrigin(binding as SubscriptionBinding, originSource))
        ) {
          return undefined;
        }
      }
      return (await resumeOwner(bindingId, { kind: "delivery", event: input.event }))
        ? undefined
        : bindingId;
    }),
  );
  return gone.filter((bindingId) => bindingId !== undefined);
}

export async function retireOwnersStep(input: {
  readonly bindingIds: readonly string[];
}): Promise<void> {
  "use step";
  await Promise.all(
    input.bindingIds.map((bindingId) => resumeOwner(bindingId, { kind: "retire" })),
  );
}

export async function retireSessionSubscriptionsStep(input: {
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  const inProcess = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("eve.in-process-subscriptions")
  ] as { readonly retireSession?: (sessionId: string) => Promise<void> } | undefined;
  if (inProcess?.retireSession !== undefined) {
    await inProcess.retireSession(input.sessionId);
    return;
  }
  try {
    await resumeKey(SESSION_KEY_SOURCE, input.sessionId, { kind: "retire" });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("Unsupported in eve: @workflow/core createWorld()")
    ) {
      return;
    }
    throw error;
  }
}

export async function reportSessionSubscriptionRetireFailureStep(input: {
  readonly error: unknown;
  readonly sessionId: string;
}): Promise<void> {
  "use step";
  logError(log, "failed to retire the session's subscriptions", input.error, {
    sessionId: input.sessionId,
  });
}

export async function startSubscriptionDeliveryStep(
  input: SubscriptionDeliveryInput,
): Promise<void> {
  "use step";
  await startWorkflowOnDeployment(
    subscriptionDeliveryWorkflowReference,
    [input],
    input.event.origin.deploymentId,
  );
}

export async function dispatchSubscriptionStep(input: SubscriptionDeliveryInput): Promise<void> {
  "use step";
  const { event } = input;
  const { compiledArtifactsSource } = event.origin;
  if (compiledArtifactsSource === undefined) {
    throw new Error("Workflow subscription step requires compiledArtifactsSource.");
  }
  const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
  const target = subscriptionTargetFromAgent(agent, compiledArtifactsSource);
  try {
    if ("channelName" in input) {
      await resolveChannelScopes(
        { emit: emitSubscriptionEvent },
        target,
        input.channelName,
        event,
        compiledArtifactsSource,
      );
      return;
    }
    const { binding } = input;
    if (!(await isDeliveryOwnedByOrigin(binding, compiledArtifactsSource))) return;
    const ctx = await deserializeContext(await bindingContext(binding, target));
    await contextStorage.run(ctx, () =>
      subscriptionSource(binding.source.kind).deliver({ ctx, binding, event }),
    );
  } catch (error) {
    if (!SubscriptionRetryError.is(error)) throw error;
    const retryAfter =
      error.retryAfter ??
      new Date(Date.now() + 60_000 * 2 ** Math.min(getStepMetadata().attempt - 1, 5));
    throw new RetryableError(error.message, { retryAfter });
  }
}

export async function closeSubscriptionStep(input: {
  readonly binding: SubscriptionBinding;
  readonly serializedContext: Record<string, unknown>;
  readonly opened: OpenedSubscription;
}): Promise<"pending" | "done"> {
  "use step";
  const ctx = await deserializeContext(input.serializedContext);
  ctx.setVirtualContext(AuthKey, input.binding.auth);
  return contextStorage.run(ctx, () =>
    subscriptionSource(input.binding.source.kind).close({
      ctx,
      binding: input.binding,
      opened: input.opened,
    }),
  );
}

function publishOutcome(outcome: SubscriptionOutcome): Promise<void> {
  return publishTo(SUBSCRIPTION_OUTCOME_NAMESPACE, outcome);
}

async function publishTo<T>(namespace: string, value: T): Promise<void> {
  const writer = getWritable<T>({ namespace }).getWriter();
  try {
    await writer.write(value);
  } finally {
    writer.releaseLock();
  }
}
