# Human input

Golden-path E2E evals for eve's human input (`packages/eve/src/harness/hitl/`):
tool approvals, response policies, budget prompts, authorizations, and model sign-in.
Each eval drives a real session over HTTP across Local, Postgres, and Vercel Worlds
and asserts on its event stream.

Expanded behavioral matrices run in-process in Vitest:

- `packages/eve/src/harness/hitl/hitl-matrix.integration.test.ts` (approvals, `once()` grants, continuation, budget hold/continue/stop/cancel)
- `packages/eve/src/hosts/local/subagents-hitl-evals.integration.test.ts` (subagent relayed approvals, `ask_question`, budget stop, cancel, steering, and `#1201` mixed parking)
- `packages/eve/src/harness/hitl/*.test.ts` and `packages/eve/src/harness/approved-call-recheck.integration.test.ts`

Relayed workflow-tool rules live in
`packages/eve/src/hosts/local/workflow-tools-evals.integration.test.ts`
(in-process behavioral suite) and
[`world-canary-core/evals/workflow`](../../../world-canary-core/evals/workflow)
(deployed world canary).

## Coverage

| Rule                                                                                 | Eval                                                                                                                    |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Approve runs the call in eve, result before the next step                            | [approve-runs-the-call](./approvals/approve-runs-the-call.eval.ts)                                                      |
| Deny settles `declined` and records a rejected, not-run call                         | [deny-records-not-run](./approvals/deny-records-not-run.eval.ts)                                                        |
| A `once()` grant is reused                                                           | [once-grant-is-reused](./approvals/once-grant-is-reused.eval.ts)                                                        |
| Another person's message joins the running turn, which keeps its caller              | [another-person-joins](./steering/another-person-joins.eval.ts)                                                         |
| A rejected responder leaves the approval open                                        | [rejected-responder-leaves-approval-open](./response-policies/rejected-responder-leaves-approval-open.eval.ts)          |
| An allowed responder settles the approval                                            | [allowed-responder-settles](./response-policies/allowed-responder-settles.eval.ts)                                      |
| A responder's authorization, then settlement                                         | [responder-authorization-then-settles](./response-policies/responder-authorization-then-settles.eval.ts)                |
| Continue resumes the same turn behind a budget prompt                                | [continue-runs-the-same-call](./budget/continue-runs-the-same-call.eval.ts)                                             |
| Stop cancels the turn, resolving once                                                | [stop-cancels-once](./budget/stop-cancels-once.eval.ts)                                                                 |
| An authorization holds the turn; the callback resumes it as the requester            | [authorization-holds-then-resumes-as-requester](./authorizations/authorization-holds-then-resumes-as-requester.eval.ts) |
| Steering withdraws an authorization and tells the model                              | [steer-declines-authorization](./authorizations/steer-declines-authorization.eval.ts)                                   |
| Cancel declines an authorization                                                     | [cancel-declines-authorization](./authorizations/cancel-declines-authorization.eval.ts)                                 |
| An approved call that needs an authorization                                         | [approved-call-needs-authorization](./authorizations/approved-call-needs-authorization.eval.ts)                         |
| A sibling sign-in is emitted beside an approval; newer attempts replace older ones   | [newer-attempt-supersedes](./authorizations/newer-attempt-supersedes.eval.ts)                                           |
| A model without the caller's credential asks, then answers in the same turn          | [sign-in-resumes-the-same-turn](./model-sign-in/sign-in-resumes-the-same-turn.eval.ts)                                  |
| A declined model sign-in fails the turn, and the next turn asks again                | [decline-fails-the-turn](./model-sign-in/decline-fails-the-turn.eval.ts)                                                |
| A dynamic model falls back to another model after a declined model sign-in           | [fallback-after-decline](./model-sign-in/fallback-after-decline.eval.ts)                                                |
| A declared subagent's model sign-in reaches the root session and continues the child | [subagent-sign-in-reaches-the-parent](./model-sign-in/subagent-sign-in-reaches-the-parent.eval.ts)                      |
