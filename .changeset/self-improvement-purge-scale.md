---
"@eve/self-improvement": patch
---

Harden `@eve/self-improvement` for high-traffic agents and monorepos: avoid reading live observation blobs during purge, tolerate individual Blob read/delete failures in purge and observation queries, scope `doctor` purge to control records, raise default Agent Runs pagination to 100 pages, preserve concrete failure/correction findings on partial observation windows, prevent `propose`-mode `update-branch` loops, filter subdirectory `pnpm` installs, bound check-run payloads, and log sanitized failure diagnostics.
