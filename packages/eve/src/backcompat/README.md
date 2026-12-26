# Backcompat Quarantine

Compatibility modules for retired wire formats and checkpoint schema upgrades live here, isolated from `kernel/`, `harness/`, `definitions/`, and `embed/` (enforced by AST Rule 73 and `guard:eve-core`).

## Sunset conditions

- **`v26/`:** Negotiates and translates historical pre-v27 session streams (including the process-local stream-version memo) and drains/imports active Workflow runs started on eve through `0.83`. Delete this entire directory once historical v26 stream replay and `<= 0.83` session handoffs are no longer required.
- **`checkpoints/`:** Live checkpoint schema upgrade chain invoked during zero-downtime deployment handoffs (`execution/session/entry.ts`). Stays active while deployment handoff upgrades remain supported.
- **`superseded-tasks/`:** Reconciles a task-table entry still `working` whose view row a previous deployment already ended as `superseded-by-message`, from sessions checkpointed before follow-ups stopped waiting subagents at admission. Delete one release after that change ships, once no such interrupted checkpoint can resume.
- **`state-layout/`:** Adopts legacy `eve.<package>.*` context keys into mounted key namespaces on checkpoint deserialization. Delete once no active sessions retain pre-mount state layouts.
- **`eve-channel/session-access.ts` (`members.kind === "legacy"`):** Admits any authenticated caller to a session when `readSessionMembers` returns `"legacy"` for pre-membership Workflow runs started before `1.10.0`. Remove this fallback (and close the legacy IDOR window by treating missing membership as denied) once all pre-`1.10.0` Workflow runs have expired.
