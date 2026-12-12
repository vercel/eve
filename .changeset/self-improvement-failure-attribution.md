---
"@eve/self-improvement": patch
---

Keep command signatures consistent with inferred error categories and show which tools account for uncategorized failures.

The analyst now sees the most common unknown failure groups across the window, including exit codes, statuses and keyed shapes when available. Calls with no usable error text are counted separately from observations that predate that signal. A standard `:other` placeholder now follows the resolved category in both current and prior windows without replacing custom signatures.
