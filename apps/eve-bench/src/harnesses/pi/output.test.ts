import assert from "node:assert/strict";
import test from "node:test";

import { assistantUsage } from "./output.ts";

const usage = {
  input: 1594,
  output: 493,
  cacheRead: 100,
  cacheWrite: 7,
  reasoning: 462,
  cost: { total: 0 },
};
const message = { role: "assistant", content: [], usage };

test("only a top-level assistant message_end carries countable usage", () => {
  assert.deepEqual(assistantUsage(JSON.stringify({ type: "message_end", message })), {
    inputTokens: 1701,
    outputTokens: 493,
    cachedTokens: 100,
  });
  // pi repeats the same message, with its usage, in these events; counting them would double usage.
  for (const type of ["message_start", "message_update", "turn_end"]) {
    assert.equal(assistantUsage(JSON.stringify({ type, message })), undefined, type);
  }
  assert.equal(
    assistantUsage(JSON.stringify({ type: "agent_end", messages: [message] })),
    undefined,
  );
  assert.equal(
    assistantUsage(JSON.stringify({ type: "message_end", message: { role: "toolResult", usage } })),
    undefined,
  );
  assert.equal(
    assistantUsage(JSON.stringify({ type: "message_end", message: { role: "assistant" } })),
    undefined,
  );
  assert.equal(assistantUsage("not json"), undefined);
  assert.deepEqual(
    assistantUsage(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", usage: { input: -5, output: "x" } },
      }),
    ),
    { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  );
});
