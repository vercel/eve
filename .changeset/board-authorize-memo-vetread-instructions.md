---
"@eve/board": patch
---

Drop the redundant static tool-inventory `instructions.md` from `@eve/board` and gate `instructions/boards.ts` when `authorizeTool` denies all board tools for a turn.
