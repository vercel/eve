---
"eve": minor
---

Fix Wave 1 harness regressions where `runInReadOnlyState` leaked across `below()` into authored `defineDynamic` resolvers and `foldCompactionSummaryMessages` merged non-user framework messages into `context.compaction`; eliminate dynamic `globalThis[Symbol.for(...)]` and `process.getBuiltinModule(id)` calls for Bun `--trim`; propagate `interactionOnly` on dynamic tools in `liveTool`; add `WorkflowToolOptions.toModelOutput` and preserve workflow program options across object spread; recognize agent-models workflow tasks as `kind: "agent"`.
