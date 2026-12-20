---
"eve": minor
---

Add delivery source/metadata projections, run step indices, OTel latency/counter/provider-tool/env-exporter enrichments, summarized gateway Claude thinking, `eveChannel` message rewriting, Slack `installationTeamId`, and Linear Agent Session helper re-exports.

- Add `channelName` on `DeliverySource`, populate it during admission, and export `isSubscriptionDelivery` and `isConnectionEventDelivery` from `eve/events`.
- Persist optional structured `metadata` on `delivery.admitted`, `DeliveryRow`, and `DeliveryObservation`.
- Expose zero-based `step` on `RunObservation`.
- Expose `timeToFirstResponseMs` and content-free `providerToolCalls` on `InstrumentationModelCallCompletedEvent` (and OTel spans) even when output capture is disabled.
- Attach `steps` and `toolCalls` counters on `InstrumentationTurnSettledEvent` and `invoke_agent` activation spans.
- Auto-construct an OTLP trace exporter from standard `OTEL_EXPORTER_OTLP_*` environment variables in `otelIntegration()` when no `traceExporter` or `spanProcessors` are supplied.
- Request summarized adaptive Claude thinking (`anthropic.thinking`) by default for gateway Anthropic models when reasoning is enabled.
- Allow `eveChannel({ onMessage })` to return replacement `message` content.
- Expose `installationTeamId` on `SlackHandle` and `SlackWorkspaceHandle`.
- Re-export Linear Agent Session helpers (`createLinearAgentSessionOnIssue`, `createLinearAgentSessionOnComment`, `listLinearAgentSessionActivities`, `updateLinearAgentSession`, `parseLinearWebhookEvent`, `verifyLinearRequest`, `signLinearWebhookBody`) from `eve/channels/linear`.
