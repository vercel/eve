import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { dispatchWebhookOccurrence } from "#runtime/webhooks/dispatch.js";
import type { WebhookSourceRef } from "#runtime/webhooks/types.js";
import type { EventOccurrence } from "#shared/webhook-events.js";

export interface DispatchWebhookOccurrenceStepInput {
  readonly source: WebhookSourceRef;
  readonly occurrence: EventOccurrence;
  readonly requestTraceContext?: SpanContext;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}

export async function dispatchWebhookOccurrenceStep(
  input: DispatchWebhookOccurrenceStepInput,
): Promise<void> {
  "use step";
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  await dispatchWebhookOccurrence(
    {
      source: input.source,
      occurrence: input.occurrence,
      requestTraceContext: input.requestTraceContext,
    },
    bundle,
  );
}
