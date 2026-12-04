import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type { EventOccurrence } from "#shared/webhook-events.js";

export type WebhookSourceRef =
  | { readonly kind: "channel"; readonly name: string; readonly routePath: string }
  | { readonly kind: "connection"; readonly name: string };

export interface WebhookBatchDeliveryInput {
  readonly source: WebhookSourceRef;
  readonly occurrences: readonly EventOccurrence[];
  readonly requestTraceContext?: SpanContext;
  readonly origin: {
    readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
    readonly deploymentId: string;
  };
}

export interface WebhookBatchDispatchInput {
  readonly source: WebhookSourceRef;
  readonly occurrences: readonly EventOccurrence[];
  readonly requestTraceContext?: SpanContext;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly bundle?: CompiledBundle;
}

export interface WebhookDispatcher {
  enqueueBatch(input: WebhookBatchDispatchInput): Promise<void>;
}

export function webhookSourceKey(source: WebhookSourceRef): string {
  return source.kind === "channel"
    ? `channel:${source.name}:${source.routePath}`
    : `connection:${source.name}`;
}
