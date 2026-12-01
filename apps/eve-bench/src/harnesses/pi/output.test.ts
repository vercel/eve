import assert from "node:assert/strict";
import test from "node:test";

import { PiTranscript, SecretRedactor } from "./output.ts";

const read = (...lines: string[]) => {
  const transcript = new PiTranscript();
  for (const line of lines) transcript.push(line);
  return transcript;
};
const end = (message: object) =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", ...message } });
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
  assert.deepEqual(read(JSON.stringify({ type: "message_end", message })).usage, {
    inputTokens: 1701,
    outputTokens: 493,
    cachedTokens: 100,
  });
  // pi repeats the same message, with its usage, in these events; counting them would double usage.
  for (const type of ["message_start", "message_update", "turn_end"]) {
    assert.equal(read(JSON.stringify({ type, message })).usage, undefined, type);
  }
  for (const line of [
    JSON.stringify({ type: "agent_end", messages: [message] }),
    JSON.stringify({ type: "message_end", message: { role: "toolResult", usage } }),
    JSON.stringify({ type: "message_end", message: { role: "assistant" } }),
    "not json",
  ])
    assert.equal(read(line).usage, undefined, line);
  assert.deepEqual(read(end({ usage: { input: -5, output: "x" } })).usage, {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  });
  // Usage sums across responses.
  assert.deepEqual(read(end({ usage }), end({ usage })).usage, {
    inputTokens: 3402,
    outputTokens: 986,
    cachedTokens: 200,
  });
});

test("pi overhead counts model steps, the first step's input, and the tools each step called", () => {
  // Trimmed from swe-lean cancel-async-tasks attempt 1 (pi 0.85.1, anthropic/claude-sonnet-5.5).
  const transcript = read(
    JSON.stringify({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "Create run.py" }] },
    }),
    end({
      content: [
        {
          type: "toolCall",
          id: "toolu_01EdphvSRYCZsgYN8DgFDBLb",
          name: "write",
          arguments: { path: "/app/run.py" },
        },
      ],
      usage: { input: 2591, output: 514, cacheRead: 0, cacheWrite: 0 },
      stopReason: "toolUse",
    }),
    JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "write" }],
        usage: { input: 2591 },
      },
    }),
    end({
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "Done." },
      ],
      usage: { input: 3124, output: 383, cacheRead: 0, cacheWrite: 0 },
      stopReason: "stop",
    }),
    end({ content: [], stopReason: "error", errorMessage: "529", usage: { input: 0, output: 0 } }),
  );
  assert.deepEqual(transcript.overhead, {
    firstStepInputTokens: 2591,
    modelSteps: 2,
    toolCalls: { write: 1 },
  });
  // Cache reads and writes are part of the prompt, as in usage.
  const text = [{ type: "text", text: "hi" }];
  assert.equal(
    read(end({ content: text, usage: { input: 3, cacheRead: 2000, cacheWrite: 100 } })).overhead
      .firstStepInputTokens,
    2103,
  );
  // A missing or non-numeric count leaves the step's input unknown instead of a partial sum or 0.
  for (const partial of [
    { output: 5 },
    { input: 3, cacheRead: 2000 },
    { input: "3", cacheRead: 0, cacheWrite: 0 },
  ]) {
    assert.deepEqual(read(end({ content: text, usage: partial })).overhead, {
      modelSteps: 1,
      toolCalls: {},
    });
  }
  // A first step without usage leaves the prompt size unknown; later steps do not stand in for it.
  const bash = [{ type: "toolCall", name: "bash" }];
  assert.deepEqual(
    read(
      end({ content: bash }),
      end({ content: bash, usage: { input: 900, cacheRead: 0, cacheWrite: 0 } }),
    ).overhead,
    { modelSteps: 2, toolCalls: { bash: 2 } },
  );
});

test("pi counts an assistant message as a model response only when it has tokens or content without an error", () => {
  for (const [line, responded] of [
    [end({ content: [{ type: "text", text: "hi" }], stopReason: "stop" }), true],
    [end({ content: [], usage: { input: 5, output: 1 }, stopReason: "error" }), true],
    [
      end({
        content: [],
        stopReason: "error",
        errorMessage: "401",
        usage: { input: 0, output: 0 },
      }),
      false,
    ],
    [end({ content: [{ type: "text", text: "" }], stopReason: "aborted" }), false],
    [
      JSON.stringify({
        type: "message_start",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      }),
      false,
    ],
    [
      JSON.stringify({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
      false,
    ],
    ["not json", false],
  ] as const)
    assert.equal(read(line).reachedModel, responded, line);
});

test("pi retains final assistant text verbatim from JSON output", () => {
  assert.equal(
    read(
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}\n',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"final\\nanswer"}]}}\n',
    ).text,
    "final\nanswer",
  );
});

test("redaction covers every byte boundary including escaped and Unicode secrets", () => {
  for (const secret of ["fake-key-abcdef", 'fake-"key', "fake-秘密"]) {
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
      const input = Buffer.from(`prefix ${form} suffix ${form}!`);
      for (let split = 0; split <= input.length; split++) {
        const redactor = new SecretRedactor(secret);
        const output =
          redactor.push(input.subarray(0, split)) +
          redactor.push(input.subarray(split)) +
          redactor.finish();
        assert.equal(output, "prefix [REDACTED] suffix [REDACTED]!");
      }
    }
  }
});
