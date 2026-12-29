# Backcompat Quarantine

Compatibility modules for retired wire formats and checkpoint schema upgrades live here, isolated from `kernel/`, `harness/`, `definitions/`, and `embed/` (enforced by AST Rule 73 and `guard:eve-core`).

## Sunset conditions

- **`v26/`:** Negotiates and translates historical pre-v27 session streams (including the process-local stream-version memo) and drains/imports active Workflow runs started on eve through `0.83`. Delete this entire directory once historical v26 stream replay and `<= 0.83` session handoffs are no longer required.
- **`checkpoints/`:** Live checkpoint schema upgrade chain invoked during zero-downtime deployment handoffs (`execution/session/entry.ts`). Stays active while deployment handoff upgrades remain supported.
- **`superseded-tasks/`:** Reconciles a task-table entry still `working` whose view row a previous deployment already ended as `superseded-by-message`, from sessions checkpointed before follow-ups stopped waiting subagents at admission. Delete one release after that change ships, once no such interrupted checkpoint can resume.
- **`state-layout/`:** Adopts legacy `eve.<package>.*` context keys into mounted key namespaces on checkpoint deserialization. Delete once no active sessions retain pre-mount state layouts.
- **`eve-channel/session-access.ts` (`members.kind === "legacy"`):** Admits any authenticated caller to a session when `readSessionMembers` returns `"legacy"` for pre-membership Workflow runs started before `1.10.0`. Remove this fallback (and close the legacy IDOR window by treating missing membership as denied) once all pre-`1.10.0` Workflow runs have expired.
- **`v26/legacy-agent-models/`:** Preserves the retired `agentModelsServeWorkflow` `"use workflow"` entry point (`workflow//src/runtime/subagents/workflow.ts//agentModelsServeWorkflow`) so in-flight `agent({ models })` serve workflow runs on Postgres World or non-skew-protected deployments can settle cleanly after `agent({ models })` migrated to `defineResumableTool`. Remove one release after that migration ships once no in-flight `agentModelsServeWorkflow` runs remain.
- **`v26/legacy-agent-router/`:** Preserves the retired `runAgentRouterTask` `"use workflow"` entry point (`workflow//src/execution/tools/agent-router-workflow.ts//runAgentRouterTask`) so in-flight `agentRouter()` workflow runs on Postgres World or non-skew-protected deployments can settle cleanly after `agentRouter()` migrated to `defineResumableTool`. Remove one release after that migration ships once no in-flight `runAgentRouterTask` runs remain.
