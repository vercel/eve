import { compactionConfig } from "#execution/compaction/config.js";
import { getInputTokenCount, withPromptMeasurement } from "#execution/compaction/engine.js";
import {
  compactedTurnInput,
  decideHistory,
  historyBeforeCall,
  lazyChange,
} from "#execution/compaction/step.js";
import { effectiveSessionUsage } from "#execution/hitl/intake.js";
import { resolveEffectiveRuntimeModel } from "#execution/model-port/call/model.js";
import { credentialedModelOf } from "#execution/model-port/call/credentialed-model.js";
import {
  nativeCompactionFor,
  prepareNativeCompactionRequest,
  unreadableCompactionWarning,
} from "#execution/model-port/model-profile.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "#harness/hitl/index.js";
import { validateHarnessModelMessages } from "#harness/messages.js";
import { admitControl, settleDelivery } from "#harness/session-machine/deliveries.js";
import { controlDeliveryFor } from "#harness/session-machine/transitions.js";
import type { CompactionPort, StepResult } from "#harness/types.js";
import { createLogger, logError } from "#context/logging.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";

const log = createLogger("harness.tool-loop");
export async function compactHistory(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<StepResult> {
  const { config } = runtime;
  const delivery = controlDeliveryFor(store.view(), config.controlDelivery);
  const { deliveryId } = delivery;
  if (store.session().history.length === 0) {
    await store.apply(admitControl(delivery, "compact", { applied: true }));
    return { outcome: { kind: "idle" }, session: store.session() };
  }
  const messages = validateHarnessModelMessages(store.session().history);
  await store.apply(admitControl(delivery, "compact"), messages);
  const budget = checkSessionUsageLimit({
    canAsk: false,
    limit: config.sessionUsageLimit ?? DEFAULT_SESSION_USAGE_LIMIT,
    session: store.session(),
    turnSequence: store.position().sequence,
    usage: await effectiveSessionUsage(runtime, store),
    window: store.view().projection.usageWindow,
  });
  if (budget.kind !== "within") {
    await store.apply(settleDelivery(deliveryId, "failed", "session-usage-limit"));
    return { outcome: { kind: "idle" }, session: store.session() };
  }
  const { projection } = store.view();
  const change = lazyChange(runtime, store, {
    changeId: nextChangeId(projection),
    prompt: messages,
    runId: nextRunId(projection),
    started: { cause: { deliveryId }, kind: "compaction" },
  });
  let outcome: "applied" | "failed" = "applied";
  try {
    const resolvedModel = await resolveEffectiveRuntimeModel(stepSourceOf(runtime, store), {
      abortSignal: config.abortSignal,
      conversation: messages,
    });
    const turnReference = resolvedModel.choice.reference;
    const compaction = compactionConfig(store.session().compaction, turnReference);
    await decideHistory(runtime, store, {
      compaction,
      betweenTurns: true,
      change,
      messages,
      turnModel: () => credentialedModelOf(resolvedModel.model, runtime.hostPorts.modelCredentials),
      turnReference,
      promptMessages: messages,
      requested: true,
      requestEnvelopeTokens: compaction.requestEnvelopeTokens,
      size: getInputTokenCount(
        messages,
        compaction,
        compaction.requestEnvelopeTokens,
        compaction.requestEnvelopeTokens,
      ),
    });
  } catch (error) {
    outcome = "failed";
    logError(log, "manual session compaction failed", error, {
      sessionId: store.session().sessionId,
    });
  }
  const reason = outcome === "failed" ? "compaction-failed" : undefined;
  await store.apply(settleDelivery(deliveryId, outcome, reason));
  return { outcome: { kind: "idle" }, session: store.session() };
}

export const defaultCompactionPort: CompactionPort = {
  beforeCall: historyBeforeCall,
  compact: compactHistory,
  measure: withPromptMeasurement,
  nativeFor: nativeCompactionFor,
  prepareNative: prepareNativeCompactionRequest,
  tokenCount: getInputTokenCount,
  turnInput: compactedTurnInput,
  warnUnreadable: unreadableCompactionWarning,
};
