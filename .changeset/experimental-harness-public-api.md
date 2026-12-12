---
"eve": minor
---

Expose composable policy harnesses via `eve/experimental/harness` and eve-native compaction history helpers via `eve/experimental/compaction`.

Set `experimental.harness` in `defineAgent()` to customize model calls, tool menus, history, and turn flow. Use `extends: false` to replace the default policies while keeping approval and usage enforcement.

Thanks @benpankow for the public harness and sandbox proposal in [#7640](https://github.com/vercel/eve/pull/7640).
