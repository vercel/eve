---
"eve": minor
---

Add `limits.interactionTimeoutMs` on `defineAgent()` and `request.expiresAt` on `interaction.opened` so unanswered human-in-the-loop interactions (approvals, `ask_question` / `ctx.ask()` questions, budget prompts, and sign-ins) expire durably instead of parking turns indefinitely.
