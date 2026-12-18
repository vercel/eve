---
issue: "#7860"
status: proposed
last_updated: "2026-12-15"
---

# Keep selected tools out of a Code Mode program

A coordinator needs to filter data in JavaScript and follow up with the same specialist later. A direct agent call returns a `taskId`. A program call starts a fresh child and returns its reply instead. Hiding the agent with `tool: false` removes the direct call too.

## Authoring API

```ts
import { workflow } from "eve/tools/workflow";

export default workflow({
  mode: "execute",
  tools: true,
  exclude: ["researcher", "desk__publish"],
});
```

`exclude?: readonly string[]` belongs to one tool-calling workflow definition, not the model's `{ js }` input. Names match the final, case-sensitive catalog name, including any namespace. There are no patterns or predicates. Duplicates collapse; absent names have no effect unless they become available. Omit the option or pass `[]` to retain the default.

## Call boundary

Keep the parent catalog intact. Direct tools, `eve__search`, `eve__tool`, and other workflow definitions retain their own availability. The coordinator can still send a follow-up with the original `taskId`.

When the program starts, combine its exclusions with any names removed from the model request. Save the union with the program so that retries and waits cannot broaden its view. Reuse recorded outcomes rather than repeating calls.

- Filter program search before ranking, limits, and counts, including connection tools and searches that pause for approval. Omit excluded names from suggestions.
- Resolve `tools.name`, `tools[name]`, and `ctx.agent(name, …)` against the same narrowed catalog. Reject an excluded name before approval, execution, or child creation. The program can catch the error and continue.
- Other names keep their approval, sign-in, and subagent limits. Excluding one tool does not exclude its siblings.

This is a choice of calling surface, not authorization or [session-level availability](https://github.com/vercel/eve/issues/5024). It does not add `taskId` to programs, change agent-only `workflow()`, or restrict what an authored workflow tool can do internally.
