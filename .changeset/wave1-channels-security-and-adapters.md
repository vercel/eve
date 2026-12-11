---
"eve": patch
---

Bound untrusted webhook body and inbound media reads across channel adapters, fix Slack `http_timeout` retry loss and API timeout/rate-limit handling, and harden channel context blocks against XML tag breakout.

- Cap webhook reads in `channel/webhook-verify.ts` (25 MiB default, 1 MiB for Discord, Telegram, and Slack with `413` responses on opt-in adapters), cap Photon inbound media reads, and bound Linear `previousComments` context splicing and upload fetch concurrency.
- Gate Slack `http_timeout` retry suppression on `handledEvents`, propagate `envelope.event_id` as `idempotencyKey` at send boundaries, add request timeouts and capped `429`/`Retry-After` handling to Slack Web API calls, and consolidate Slack sign-in and failure notices onto shared channel helpers.
- Fix `linqChannel({ credentials: { signingSecret } })` dropping standalone signing secrets, cache Teams JWKS with TTL and key-rotation refresh, derive GitHub inbound state once and preserve real `repository.private` visibility on rebuilt context, and neutralize XML tags in `<*_context>` builders.
- Move internal `route-context.ts` keys to non-enumerable Symbols, extract `channels/chat-sdk/stream.ts`, remove unexported `public/channels/slack/{defaults,renderers}.ts` shims, and document the sunset condition for `eve-channel/session-access.ts`'s legacy fallback.
