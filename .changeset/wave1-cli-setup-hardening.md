---
"eve": patch
---

Hardened the `eve` CLI, dev TUI, and setup wizard across Windows command execution, exit-code telemetry, atomic `.env` handling, non-interactive contracts, and TUI key dispatch.

Eliminated unquoted `shell: true` argument injection in Windows Vercel CLI invocation and added `PATHEXT` resolution to diagnostic dumps; restored `eve eval`, `eve deploy`, and `eve link` exit-code and telemetry reporting with shared CLI bootstrap; consolidated `.env` reading and atomic CRLF-preserving writing onto `appendEnv` with timeouts on setup integration HTTP calls; unified non-interactive `--answer <key=value>` guidance, empty multi-select rejection, and NDJSON blocked/failed exit codes; replaced the TUI single-slot key consumer with a token-scoped key-mode stack, moved TUI setup flow imports into a non-TUI seam, aligned `/model` reasoning on `provider-default`, cleared all `SessionObservers` state on reset, and removed dead setup and CLI code.
