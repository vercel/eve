---
issue: "#7837"
status: proposed
last_updated: "2026-12-15"
---

# Read saved tool results without a sandbox

An unattended agent may need to inspect an earlier report without running the tool again. The report should remain readable in the same session after a restart or a sandbox replacement. This proposal extends [sandbox offload](./offload-content.md) with an optional application store and a matching reader. It does not add a storage service to eve.

## What needs to survive

On [main at 5dbd8fb](https://github.com/vercel/eve/commit/5dbd8fb149eb2abfcccb352ec0f7a8eef682a225), a local scripted conversation returned a 24,033-byte JSON projection inline without a sandbox provider. The summary fallback returned a description without a reference. With just-bash, the file stayed readable across turns and after a stop. Deleting the sandbox left the old note in history but removed the file.

The saved value must be the text or JSON **after** `toModelOutput`, not the original tool result. In a local MCP call, a field omitted from the saved JSON was still present in `structuredContent`. Reading raw events as in [#1040](https://github.com/vercel/eve/issues/1040) would not preserve that distinction. Keep `call.settled` and `structuredContent` unchanged.

## Proposed API

An author selects the store on a tool or connection with `offloadContent({ store })` from `eve/tools`. The author also exports `readOffloadedContent({ store })` from a tool file, for example `agent/tools/read_tool_result.ts`. Start with one store and one reader per agent. Use the reader's registered tool name in the note, not a hardcoded command. Do not install an always-on reader.

```ts
interface OffloadStore {
  write(input: {
    scope: string;
    callId: string;
    toolName: string;
    mediaType: "text/plain" | "application/json";
    text: string;
  }): Promise<{ ref: string }>;
  read(input: {
    scope: string;
    ref: string;
    offsetBytes: number;
    maxBytes: number;
  }): Promise<{ text: string; nextOffsetBytes?: number } | null>;
}
```

An explicit store takes precedence even if a sandbox is available. Do not open a sandbox or write a second copy. Without a store, keep the existing sandbox behavior, including eviction.

## Write and read rules

1. Project the output and apply the existing UTF-8 byte budget. Small results, errors, and file parts stay on their current paths. Keep the 10 MiB save ceiling.
2. Before saving, require an available reader and a reusable session. eve must supply the same opaque scope on write and read, bound to the agent, session, and verified caller. The current projection context has no session field. The host must provide this binding; it cannot come from model input or from a call ID alone.
3. The adapter saves the projection and returns an opaque reference. Replaying a write for the same scoped call and content must return the same reference. Never replace a different projection behind an existing reference. The adapter owns expiry, quotas, and deletion.
4. Return a short note with the size, shape, reference, and reader name. Do not include storage URLs or scope values. Missing scope or reader, oversized saves, and failed writes use the existing `inline` or `summary` fallback without a reference. This includes one-off MCP calls without a reusable session.
5. The reader accepts only `ref` and an optional byte offset. Return a UTF-8-safe page of at most 8 KiB and a strictly increasing next offset if more remains. Never offload the reader's own pages. Expired, unknown, or out-of-scope references give the same unavailable result. Never rerun the original tool automatically.

## Acceptance criteria

- With and without a sandbox, save a projected result, restart the host, and read a marker from its second page in the same session. Replacing the sandbox must not change the result.
- Check a multibyte character across the page boundary, a replayed write, and two different callers using the same tool. Only the original caller and session can read the projection. A removed field never appears in any page.
- Compare keyed and one-off MCP calls, both fallbacks, a missing reader, and a failing store. A note must never promise an unreadable result on a failed save.

Cross-session sharing, managed storage, and changes to raw event retention are separate decisions.
