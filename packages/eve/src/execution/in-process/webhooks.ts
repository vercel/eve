import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { dispatchWebhookOccurrence } from "#runtime/webhooks/dispatch.js";
import {
  webhookSourceKey,
  type WebhookBatchDispatchInput,
  type WebhookDispatcher,
} from "#runtime/webhooks/types.js";

const MAX_REMEMBERED_IDS_PER_SOURCE = 256;

export function createInProcessWebhookDispatcher(): WebhookDispatcher {
  const seenBySource = new Map<string, string[]>();

  const claim = (sourceKey: string, occurrenceId: string): boolean => {
    let seen = seenBySource.get(sourceKey);
    if (seen === undefined) {
      seen = [];
      seenBySource.set(sourceKey, seen);
    }
    if (seen.includes(occurrenceId)) return false;
    seen.push(occurrenceId);
    if (seen.length > MAX_REMEMBERED_IDS_PER_SOURCE) seen.shift();
    return true;
  };

  return {
    async enqueueBatch(input: WebhookBatchDispatchInput): Promise<void> {
      const bundle =
        input.bundle ??
        (await getCompiledRuntimeAgentBundle({
          compiledArtifactsSource: input.compiledArtifactsSource,
        }));
      const sourceKey = webhookSourceKey(input.source);
      const errors: unknown[] = [];
      for (const occurrence of input.occurrences) {
        if (!claim(sourceKey, occurrence.id)) continue;
        try {
          await dispatchWebhookOccurrence(
            {
              source: input.source,
              occurrence,
              requestTraceContext: input.requestTraceContext,
            },
            bundle,
          );
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, `Webhook batch for "${input.source.name}" had failures.`);
      }
    },
  };
}
