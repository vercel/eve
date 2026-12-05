import type { TextStreamPart, ToolSet } from "ai";
import { describe, expect, it } from "vitest";

import type { SettledEagerCall } from "#harness/eager-inline-calls.js";
import { createCarriedHistoryRecorder } from "#harness/model-call/carried-history.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";

async function record(parts: readonly TextStreamPart<ToolSet>[]) {
  const recorder = createCarriedHistoryRecorder();
  async function* source() {
    for (const part of parts) yield part;
  }
  const yielded: TextStreamPart<ToolSet>[] = [];
  for await (const part of recorder.wrap(source())) yielded.push(part);
  expect(yielded).toEqual(parts);
  return recorder;
}

function settledCall(
  toolCallId: string,
  toolName: string,
  input: unknown = {},
  output = "ok",
): SettledEagerCall {
  return {
    call: { input, toolCallId, toolName, type: "tool-call" },
    outcome: {
      settled: [
        {
          part: {
            output: { type: "text", value: output },
            toolCallId,
            toolName,
            type: "tool-result",
          },
        },
      ],
      toolResults: [],
    },
  };
}

describe("createCarriedHistoryRecorder", () => {
  it("returns undefined when no calls have settled results", async () => {
    const recorder = await record([
      { input: {}, toolCallId: "call_1", toolName: "lookup", type: "tool-call" },
    ]);
    expect(
      recorder.buildMessages([
        {
          call: { input: {}, toolCallId: "call_1", toolName: "lookup", type: "tool-call" },
          outcome: { settled: [], toolResults: [] },
        },
      ]),
    ).toBeUndefined();
  });

  it("preserves completed reasoning, redacted reasoning, narration text, and tool providerOptions while excluding trailing unclosed parts", async () => {
    const recorder = await record([
      { id: "r_signed", type: "reasoning-start" },
      { id: "r_signed", text: "Plan first.", type: "reasoning-delta" },
      {
        id: "r_signed",
        providerMetadata: { anthropic: { signature: "sig_1" } },
        text: "",
        type: "reasoning-delta",
      },
      { id: "r_signed", type: "reasoning-end" },
      {
        id: "r_redacted",
        providerMetadata: { anthropic: { redactedData: "blob_1" } },
        type: "reasoning-start",
      },
      { id: "r_redacted", type: "reasoning-end" },
      { id: "t_1", type: "text-start" },
      { id: "t_1", text: "Posting now.", type: "text-delta" },
      { id: "t_1", type: "text-end" },
      {
        input: { id: "a" },
        providerMetadata: { google: { thoughtSignature: "ts_1" } },
        toolCallId: "call_1",
        toolName: "post",
        type: "tool-call",
      },
      { id: "t_after", type: "text-start" },
      { id: "t_after", text: "After carried call.", type: "text-delta" },
      { id: "t_after", type: "text-end" },
      { input: {}, toolCallId: "call_dropped", toolName: "finish", type: "tool-call" },
      { id: "r_unclosed", type: "reasoning-start" },
      { id: "r_unclosed", text: "Cut off", type: "reasoning-delta" },
    ]);

    const messages = recorder.buildMessages([settledCall("call_1", "post", { id: "a" })]);
    expect(messages).toEqual([
      {
        content: [
          {
            providerOptions: { anthropic: { signature: "sig_1" } },
            text: "Plan first.",
            type: "reasoning",
          },
          {
            providerOptions: { anthropic: { redactedData: "blob_1" } },
            text: "",
            type: "reasoning",
          },
          { text: "Posting now.", type: "text" },
          {
            input: { id: "a" },
            providerOptions: { google: { thoughtSignature: "ts_1" } },
            toolCallId: "call_1",
            toolName: "post",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "call_1",
            toolName: "post",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);
  });

  it("inherits thoughtSignature onto the first carried tool call when an earlier signed call was dropped", async () => {
    const recorder = await record([
      {
        input: {},
        providerMetadata: { google: { thoughtSignature: "ts_batch" } },
        toolCallId: "call_dropped",
        toolName: "ends_first",
        type: "tool-call",
      },
      {
        input: { n: 1 },
        toolCallId: "call_carried_1",
        toolName: "lookup",
        type: "tool-call",
      },
      {
        input: { n: 2 },
        toolCallId: "call_carried_2",
        toolName: "lookup",
        type: "tool-call",
      },
    ]);

    const messages = recorder.buildMessages([
      settledCall("call_carried_1", "lookup", { n: 1 }),
      settledCall("call_carried_2", "lookup", { n: 2 }),
    ]);
    expect(messages?.[0].content).toEqual([
      {
        input: { n: 1 },
        providerOptions: { google: { thoughtSignature: "ts_batch" } },
        toolCallId: "call_carried_1",
        toolName: "lookup",
        type: "tool-call",
      },
      {
        input: { n: 2 },
        toolCallId: "call_carried_2",
        toolName: "lookup",
        type: "tool-call",
      },
    ]);
  });

  it("prunes orphaned reasoning items followed only by dropped tool calls before a later reasoning block", async () => {
    const recorder = await record([
      {
        id: "rs_1",
        providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_1" } },
        type: "reasoning-start",
      },
      { id: "rs_1", text: "Orphaned.", type: "reasoning-delta" },
      { id: "rs_1", type: "reasoning-end" },
      { input: {}, toolCallId: "call_dropped", toolName: "ends_first", type: "tool-call" },
      {
        id: "rs_2",
        providerMetadata: { openai: { itemId: "rs_2", reasoningEncryptedContent: "enc_2" } },
        type: "reasoning-start",
      },
      { id: "rs_2", text: "Kept.", type: "reasoning-delta" },
      { id: "rs_2", type: "reasoning-end" },
      { input: {}, toolCallId: "call_kept", toolName: "post", type: "tool-call" },
    ]);

    const messages = recorder.buildMessages([settledCall("call_kept", "post")]);
    expect(messages?.[0].content).toEqual([
      {
        providerOptions: { openai: { itemId: "rs_2", reasoningEncryptedContent: "enc_2" } },
        text: "Kept.",
        type: "reasoning",
      },
      { input: {}, toolCallId: "call_kept", toolName: "post", type: "tool-call" },
    ]);
  });

  it("keeps an earlier reasoning item when completed narration text separates it from a dropped call", async () => {
    const recorder = await record([
      { id: "rs_1", providerMetadata: { openai: { itemId: "rs_1" } }, type: "reasoning-start" },
      { id: "rs_1", text: "First.", type: "reasoning-delta" },
      { id: "rs_1", type: "reasoning-end" },
      { id: "t_1", type: "text-start" },
      { id: "t_1", text: "Checking...", type: "text-delta" },
      { id: "t_1", type: "text-end" },
      { input: {}, toolCallId: "call_dropped", toolName: "ends_first", type: "tool-call" },
      { id: "rs_2", providerMetadata: { openai: { itemId: "rs_2" } }, type: "reasoning-start" },
      { id: "rs_2", text: "Second.", type: "reasoning-delta" },
      { id: "rs_2", type: "reasoning-end" },
      { input: {}, toolCallId: "call_kept", toolName: "post", type: "tool-call" },
    ]);

    const messages = recorder.buildMessages([settledCall("call_kept", "post")]);
    expect(messages?.[0].content).toEqual([
      { providerOptions: { openai: { itemId: "rs_1" } }, text: "First.", type: "reasoning" },
      { text: "Checking...", type: "text" },
      { providerOptions: { openai: { itemId: "rs_2" } }, text: "Second.", type: "reasoning" },
      { input: {}, toolCallId: "call_kept", toolName: "post", type: "tool-call" },
    ]);
  });

  it("preserves raw catalog route names for deferred tool calls", async () => {
    const recorder = await record([
      {
        input: { input: { id: "item-1" }, name: "deferred_write" },
        toolCallId: "call_def",
        toolName: CALL_TOOL_NAME,
        type: "tool-call",
      },
    ]);

    const messages = recorder.buildMessages([
      settledCall("call_def", "deferred_write", { id: "item-1" }),
    ]);
    expect(messages).toEqual([
      {
        content: [
          {
            input: { input: { id: "item-1" }, name: "deferred_write" },
            toolCallId: "call_def",
            toolName: CALL_TOOL_NAME,
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "call_def",
            toolName: CALL_TOOL_NAME,
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);
  });
});
