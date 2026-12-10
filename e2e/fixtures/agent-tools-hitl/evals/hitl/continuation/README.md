# User-message continuation

Every accepted user message must reach its own answer, required input request, or explicit failure/cancellation. An unanswered request cannot silently stop that message's work.

This directory keeps the two World-suite golden-path continuation evals across Local, Postgres, and Vercel Worlds:

| Conversation                  | Required outcome                         | Eval                                         |
| ----------------------------- | ---------------------------------------- | -------------------------------------------- |
| Read while A waits            | Report returned status; A is cancelled   | [read](./read.eval.ts)                       |
| Approve newer B while A waits | Execute B, read, and reply; A never runs | [approve sibling](./approve-sibling.eval.ts) |

Additional continuation cases (tool error, invalid input, `once()` grants, and budget hold/continue/stop/cancel) run in-process in [`packages/eve/src/harness/hitl/hitl-matrix.integration.test.ts`](../../../../../../packages/eve/src/harness/hitl/hitl-matrix.integration.test.ts).
