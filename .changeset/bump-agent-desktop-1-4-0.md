---
"@eve/agent-desktop": minor
---

`@eve/agent-desktop` now targets agent-desktop 1.4.0, which refuses focus changes and clipboard writes in its default headless mode.

Sandbox templates that include `AGENT_DESKTOP_REVALIDATION_KEY` rebuild with the new CLI; a custom `installSpec` or `binary` must install agent-desktop 1.4. `launch` passes `--activate` only when the extension runs `headed` (pass `activate` to override), `focus_window`, `clipboard_set`, and `clipboard_clear` now require `headed: true`, and headless `press` needs `app` or `windowId`.
