import { ContextContainer } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionTraceSeedKey } from "#context/keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import { subscriptionWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  resolveCurrentWorkflowDeploymentId,
  startWorkflowOnCurrentDeployment,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { type CompiledBundle, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  isCompiledBundleTarget,
  type SubscriptionRuntimeTarget,
} from "#execution/subscriptions/runtime-target.js";
import { indexedActiveKeys } from "#hosts/workflow/subscriptions/key-index.js";
import { findOwnerHook, resumeKey, resumeOwner } from "#hosts/workflow/subscriptions/hooks.js";
import {
  readPublishedOutcome,
  readPublishedOutcomeNow,
} from "#hosts/workflow/subscriptions/published-outcome.js";
import {
  SUBSCRIPTION_OUTCOME_NAMESPACE,
  sourceRef,
  subscriptionKeyHookToken,
  type OpenedSubscription,
  type SubscriptionBinding,
  type SubscriptionEvent,
  type SubscriptionKeyMessage,
  type SubscriptionOccurrence,
  type SubscriptionOutcome,
  type SubscriptionSourceRef,
} from "#execution/subscriptions/state.js";

export async function bindingContext(
  binding: Pick<SubscriptionBinding, "auth" | "sessionId" | "traceSeed">,
  target: SubscriptionRuntimeTarget | CompiledBundle,
): Promise<Record<string, unknown>> {
  const ctx = new ContextContainer({ localDevRequest: undefined });
  if (isCompiledBundleTarget(target)) {
    const { compiledSessionAgent } = await import("#execution/session/compiled-session-agent.js");
    ctx.set(SessionAgentKey, await compiledSessionAgent(target));
  } else if (target.sessionAgent !== undefined) {
    ctx.set(SessionAgentKey, target.sessionAgent);
  } else if (target.bundle !== undefined) {
    const { compiledSessionAgent } = await import("#execution/session/compiled-session-agent.js");
    ctx.set(SessionAgentKey, await compiledSessionAgent(target.bundle));
  }
  ctx.set(AuthKey, binding.auth);
  if (binding.traceSeed !== undefined) ctx.set(SessionTraceSeedKey, binding.traceSeed);
  ctx.set(SessionIdKey, binding.sessionId);
  return serializeContext(ctx);
}

export async function startSubscriptionOwner(
  binding: SubscriptionBinding,
  target: SubscriptionRuntimeTarget | CompiledBundle,
  signal?: AbortSignal,
): Promise<OpenedSubscription | undefined> {
  const run = await startWorkflowOnCurrentDeployment(subscriptionWorkflowReference, [
    {
      binding,
      serializedContext: await bindingContext(binding, target),
    },
  ]);
  let outcome = await readPublishedOutcome<SubscriptionOutcome>(
    run.runId,
    SUBSCRIPTION_OUTCOME_NAMESPACE,
    signal,
  );
  if (outcome !== undefined && "ownerRunId" in outcome)
    outcome = await readPublishedOutcome<SubscriptionOutcome>(
      outcome.ownerRunId,
      SUBSCRIPTION_OUTCOME_NAMESPACE,
      signal,
    );
  if (outcome !== undefined && "ownerRunId" in outcome)
    throw new Error("Subscription ownership did not resolve.");
  if (outcome === undefined) return undefined;
  if ("error" in outcome) throw Object.assign(new Error(outcome.error), { status: outcome.status });
  return outcome.opened;
}

export async function findSubscriptionOwner(
  bindingId: string,
): Promise<{ binding: SubscriptionBinding; opened: OpenedSubscription | undefined } | undefined> {
  const hook = await findOwnerHook(bindingId);
  if (hook === undefined) return undefined;
  const outcome = await readPublishedOutcomeNow<SubscriptionOutcome>(
    hook.runId,
    SUBSCRIPTION_OUTCOME_NAMESPACE,
  );
  if (outcome !== undefined && !("opened" in outcome)) return undefined;
  return { binding: (await hook.metadata) as SubscriptionBinding, opened: outcome?.opened };
}

export function retireSubscriptionOwner(bindingId: string): Promise<boolean> {
  return resumeOwner(bindingId, { kind: "retire" });
}

async function eventFrom(
  occurrence: SubscriptionOccurrence,
  source: RuntimeCompiledArtifactsSource,
): Promise<SubscriptionEvent> {
  return {
    ...occurrence,
    origin: {
      deploymentId: await resolveCurrentWorkflowDeploymentId(),
      compiledArtifactsSource: source,
    },
  };
}

export async function emitSubscriptionEvent(
  channelName: string,
  keys: readonly string[],
  occurrence: SubscriptionOccurrence,
  source: RuntimeCompiledArtifactsSource,
): Promise<boolean> {
  if (keys.length === 0) return false;
  const keySource = { kind: "channel", name: channelName } as const;
  const tokens = new Map(keys.map((key) => [subscriptionKeyHookToken(keySource, key), key]));
  const active = await indexedActiveKeys([...tokens.keys()]);
  const live =
    active === undefined ? [...tokens.values()] : active.flatMap((t) => tokens.get(t) ?? []);
  if (live.length === 0) return false;
  let event: Promise<SubscriptionEvent> | undefined;
  const message = async (): Promise<SubscriptionKeyMessage> => ({
    kind: "emit",
    event: await (event ??= eventFrom(occurrence, source)),
  });
  const resumed = await Promise.all(live.map((key) => resumeKey(keySource, key, message)));
  return resumed.some((runId) => runId !== undefined);
}

export async function deliverSubscriptionEvent(
  bindingId: string,
  from: SubscriptionSourceRef,
  occurrence: SubscriptionOccurrence,
  source: RuntimeCompiledArtifactsSource,
): Promise<boolean> {
  const hook = await findOwnerHook(bindingId);
  if (hook === undefined) return false;
  const owner = sourceRef(((await hook.metadata) as SubscriptionBinding).source);
  if (owner.kind !== from.kind || owner.name !== from.name) return false;
  return resumeOwner(bindingId, { kind: "delivery", event: await eventFrom(occurrence, source) });
}
