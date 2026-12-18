---
"eve": minor
---

Add `delay` to `mockModel` responses, so evals can simulate a provider's timing.

`firstChunkMs` waits before the first chunk, like a model's time to first token, and `betweenPartsMs` spaces the response's text and tool calls. With a delay, each tool call also streams its input (`tool-input-start`, `tool-input-delta`, `tool-input-end`) before the call, as providers do. Responses without `delay` stream all at once, as before.

```ts
mockModel(() => ({
  delay: { firstChunkMs: 300, betweenPartsMs: 150 },
  toolCalls: [{ name: "lookup_account", input: { accountId: "acct-1" } }],
}));
```
