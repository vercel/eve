import { createHook, sleep } from "#compiled/@workflow/core/index.js";
import { claimHookOwnership, disposeHook, isHookConflictError } from "#execution/hook-ownership.js";
import { dispatchWebhookOccurrenceStep } from "#runtime/webhooks/steps.js";
import { webhookSourceKey, type WebhookBatchDeliveryInput } from "#runtime/webhooks/types.js";

const WEBHOOK_DEDUPE_WINDOW_MS = 15 * 60_000;

export function webhookDeliveryHookToken(sourceKey: string, occurrenceId: string): string {
  return `eve:webhook-delivery:${encodeURIComponent(sourceKey)}:${encodeURIComponent(occurrenceId)}`;
}

export async function webhookDeliveryWorkflow(input: WebhookBatchDeliveryInput): Promise<void> {
  "use workflow";
  const sourceKey = webhookSourceKey(input.source);
  const claimedHooks: ReturnType<typeof createHook>[] = [];
  const errors: unknown[] = [];

  for (const occurrence of input.occurrences) {
    const hook = createHook({ token: webhookDeliveryHookToken(sourceKey, occurrence.id) });
    try {
      await claimHookOwnership(hook);
    } catch (error) {
      if (isHookConflictError(error)) continue;
      throw error;
    }
    claimedHooks.push(hook);
    try {
      await dispatchWebhookOccurrenceStep({
        source: input.source,
        occurrence,
        requestTraceContext: input.requestTraceContext,
        compiledArtifactsSource: input.origin.compiledArtifactsSource,
      });
    } catch (error) {
      errors.push(error);
    }
  }

  if (claimedHooks.length > 0 && errors.length === 0) {
    await sleep(WEBHOOK_DEDUPE_WINDOW_MS);
  }
  for (const hook of claimedHooks) {
    await disposeHook(hook);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `Webhook batch for "${input.source.name}" had failures.`);
  }
}
