---
"eve": minor
---

Sandbox providers can now declare static `homeDir` and `skillsRoot` metadata, serve bounded line ranges through `readTextRange()`, report provider-side output truncation via `SandboxProcess.wait()`, configure bash output budgets, expose `ports` and `getPortUrl()`, and adopt persisted session state across provider migrations via `withAdoptedSandboxSessionStates()`.
