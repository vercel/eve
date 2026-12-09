---
"@eve/board": minor
---

Add top-level `authorizeTool` to `@eve/board` so agents can gate which board tools are offered on each turn by caller auth and channel (memoized per turn, fail-closed across all 22 board tools; Eve's `no_reply` control tool stays ungated).

Note: `@eve/board/tools` exports (other than `no_reply`) are now `defineDynamic()` values rather than static `defineTool()` objects. Direct re-exports such as `export { reply as default } from "@eve/board/tools"` continue to work; custom wrappers that previously wrapped or spread static exports from `@eve/board/tools` should switch to `authorizeTool`.
