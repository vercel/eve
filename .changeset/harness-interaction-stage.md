---
"eve": minor
---

Add the `interaction: { open, respond }` stage and `createInteractionTimeoutHarness()` to `defineHarness()` (`eve/experimental/harness`), along with `expiresAt`, `data`, and `acceptsTypedAnswers` on `InteractionRequest`, enabling durable interaction expiry (`outcome: "expired"`), buttons-only approvals, structured card payloads, localized interaction text, and monotonic responder vetting across approvals, questions, sign-ins, and budget prompts.
