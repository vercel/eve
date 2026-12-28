# Backcompat Quarantine

Compatibility modules for retired wire formats and checkpoint schema upgrades live here, isolated from `kernel/`, `harness/`, `definitions/`, and `embed/` (enforced by AST Rule 73 and `guard:eve-core`).

## Sunset conditions

- **`v26/`:** Translates historical pre-v27 session streams and drains/imports active Workflow runs started on eve through `0.83`. Delete this entire directory once historical v26 stream replay and `<= 0.83` legacy turn-workflow imports are no longer required.
- **`superseded-tasks/`:** Reconciles a task-table entry still `working` whose view row a previous deployment already ended as `superseded-by-message`, from sessions checkpointed before follow-ups stopped waiting subagents at admission. Delete one release after that change ships, once no such interrupted checkpoint can resume.
- **`state-layout/`:** Adopts legacy `eve.<package>.*` context keys into mounted key namespaces on checkpoint deserialization. Delete once no active sessions retain pre-mount state layouts.
- **`eve-channel/session-access.ts` (`members.kind === "legacy"`):** Admits any authenticated caller to a session when `readSessionMembers` returns `"legacy"` for pre-membership Workflow runs started before `1.10.0`. Remove this fallback (and close the legacy IDOR window by treating missing membership as denied) once all pre-`1.10.0` Workflow runs have expired.
- **`v30-handoff/`:** Adopts legacy `{ kind: "handoff" }` Workflow transfers from pre-`1.31` deployments and triggers parked `session-prewarm` transfers when `1.31+` ingress reaches a pre-`1.31` owner. Delete this directory and its Workflow host call sites once pre-`1.31` sessions have drained past the 30-day default session timeout.
