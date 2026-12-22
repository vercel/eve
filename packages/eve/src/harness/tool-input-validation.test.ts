import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { defineTool } from "#embed/bare-core-agent.js";
import { defaultStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createBareCoreTestSession } from "#testing/bare-core-session.js";
import { streamChunks, textStreamResult, usage } from "#testing/scripted-model.js";
import { defineJsonSchema } from "#tools/schema.js";

const toolCall = (
  toolCallId: string,
  toolName: string,
  input: string,
): LanguageModelV4StreamPart => ({
  input,
  toolCallId,
  toolName,
  type: "tool-call",
});

const finish = (
  unified: "length" | "other" | "stop" | "tool-calls",
): LanguageModelV4StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage,
});

function scriptedModel(responses: readonly (readonly LanguageModelV4StreamPart[] | string)[]) {
  const queue = [...responses];
  return new MockLanguageModelV4({
    doStream: async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("No scripted response left.");
      return typeof next === "string" ? textStreamResult(next) : streamChunks(next);
    },
    modelId: "validation-model",
    provider: "eve-integration-mock",
  });
}

function findToolResult(messages: readonly ModelMessage[], toolCallId: string): unknown {
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    const result = message.content.find(
      (part) => part.type === "tool-result" && part.toolCallId === toolCallId,
    );
    if (result !== undefined) return result;
  }
  return undefined;
}

describe("framework tool input validation (real AI SDK)", () => {
  it("rejects invalid eve__reply input instead of settling the turn", async () => {
    const model = scriptedModel([
      [
        toolCall("final-invalid", REPLY_TOOL_NAME, JSON.stringify({ answer: 42 })),
        finish("tool-calls"),
      ],
      [
        toolCall("final-valid", REPLY_TOOL_NAME, JSON.stringify({ answer: "done" })),
        finish("tool-calls"),
      ],
    ]);
    const session = createBareCoreTestSession({
      model,
      use: [defaultStructuredOutputHarness],
    });

    const result = await session.send("Finish the task.", {
      outputSchema: {
        additionalProperties: false,
        properties: { answer: { type: "string" } },
        required: ["answer"],
        type: "object",
      },
    });

    expect(model.doStreamCalls).toHaveLength(2);
    expect(findToolResult(model.doStreamCalls[1]?.prompt ?? [], "final-invalid")).toMatchObject({
      output: expect.objectContaining({ type: "error-text" }),
      toolName: REPLY_TOOL_NAME,
    });
    expect(result.status).toBe("idle");
    expect(result.settledTurn).toEqual({ output: { answer: "done" } });
  });

  it.each([
    {
      name: "length beside a truncated call",
      reason: "length" as const,
      truncated: [{ input: '{"path": "notes/bob', toolCallId: "read-truncated" }],
    },
    { name: "length alone", reason: "length" as const, truncated: [] },
    { name: "other", reason: "other" as const, truncated: [] },
    { name: "missing finish event", reason: undefined, truncated: [] },
  ])("answers complete tool calls ended early: $name", async ({ reason, truncated }) => {
    const skippedCallId = "read-skipped";
    const model = scriptedModel([
      [
        toolCall(skippedCallId, "read_note", JSON.stringify({ path: "notes/alice.md" })),
        ...truncated.map((call) => toolCall(call.toolCallId, "read_note", call.input)),
        ...(reason === undefined ? [] : [finish(reason)]),
      ],
      "I will read Alice's note again.",
    ]);
    const execute = vi.fn(async () => ({ text: "Meeting moved to Friday." }));
    const session = createBareCoreTestSession({
      model,
      tools: {
        read_note: defineTool({
          description: "Read one of Alice's notes.",
          execute,
          inputSchema: defineJsonSchema({
            properties: { path: { type: "string" } },
            required: ["path"],
            type: "object",
          }),
        }),
      },
    });

    const result = await session.send("Read Alice's and Bob's notes.");

    expect(execute).not.toHaveBeenCalled();
    expect(model.doStreamCalls).toHaveLength(2);
    const retryPrompt = model.doStreamCalls[1]?.prompt ?? [];
    const expectedResult = {
      output: {
        type: "error-text",
        value: expect.stringContaining(`finish reason: ${reason ?? "other"}`),
      },
    };
    expect(findToolResult(retryPrompt, skippedCallId)).toMatchObject(expectedResult);
    for (const call of truncated)
      expect(findToolResult(retryPrompt, call.toolCallId)).toBeDefined();
    expect(result.status).toBe("idle");
  });

  it("settles a streamed call cut short at the output limit before the step completes", async () => {
    const model = scriptedModel([
      [
        toolCall("read-skipped", "read_note", JSON.stringify({ path: "notes/alice.md" })),
        finish("length"),
      ],
      "Done.",
    ]);
    const session = createBareCoreTestSession({
      model,
      tools: {
        read_note: defineTool({
          description: "Read one of Alice's notes.",
          execute: async () => ({ text: "Meeting moved to Friday." }),
          inputSchema: defineJsonSchema({ type: "object" }),
        }),
      },
    });

    await session.send("Read Alice's note.");
    const events = (await session.events()).flatMap((event) => {
      if (event.type === "call.requested") return [`call.requested:${event.data.callId}`];
      if (event.type === "call.settled")
        return [`call.settled:${event.data.callId}:${event.data.outcome}`];
      if (event.type === "model.started" || event.type === "model.settled") return [event.type];
      return [];
    });

    expect(events.slice(0, 4)).toEqual([
      "model.started",
      "call.requested:read-skipped",
      "call.settled:read-skipped:failed",
      "model.settled",
    ]);
  });

  it("records calls the AI SDK rejects without persisting their raw input", async () => {
    const pasted = "Alice's pasted meeting notes. ".repeat(100);
    const secret = "privKey";
    const model = scriptedModel([
      [
        toolCall("call-unknown", "read_calendar", JSON.stringify({ day: "friday" })),
        toolCall("call-schema", "read_note", JSON.stringify({ path: 7, notes: pasted })),
        toolCall("call-json", "read_note", `{"path": ${secret}}`),
        finish("tool-calls"),
      ],
      "I will retry with a valid path.",
    ]);
    const execute = vi.fn(async () => ({ text: "Meeting moved to Friday." }));
    const session = createBareCoreTestSession({
      model,
      tools: {
        read_note: defineTool({
          description: "Read one of Alice's notes.",
          execute,
          inputSchema: defineJsonSchema({
            properties: { path: { type: "string" } },
            required: ["path"],
            type: "object",
          }),
        }),
      },
    });

    await session.send("Read Alice's note.");
    const events = (await session.events()).filter(
      (event): event is Extract<SessionStreamEvent, { type: "call.requested" | "call.settled" }> =>
        event.type === "call.requested" || event.type === "call.settled",
    );

    expect(events.map((event) => `${event.type}:${event.data.callId}`)).toEqual([
      "call.requested:call-unknown",
      "call.settled:call-unknown",
      "call.requested:call-schema",
      "call.settled:call-schema",
      "call.requested:call-json",
      "call.settled:call-json",
    ]);
    for (const event of events) {
      if (event.type === "call.requested") {
        expect(event.data.input).toBeUndefined();
        expect(event.data.inputError?.code).toBe("INVALID_TOOL_INPUT");
      } else {
        expect(event.data.outcome).toBe("failed");
      }
      expect(JSON.stringify(event)).not.toContain("pasted meeting notes");
      expect(JSON.stringify(event)).not.toContain(secret);
      expect(JSON.stringify(event).length).toBeLessThan(2000);
    }
    expect(events[0]?.data).toMatchObject({
      capability: { name: "read_calendar" },
      inputError: { message: expect.stringContaining("read_calendar") },
    });
    expect(events[2]?.data).toMatchObject({
      capability: { name: "read_note" },
      inputError: { message: expect.stringContaining("path") },
    });
    expect(events[4]?.data).toMatchObject({
      inputError: { message: "Tool input is not valid JSON." },
    });
    expect(events[5]?.data).toMatchObject({ output: "Tool input is not valid JSON." });

    const retryPrompt = model.doStreamCalls[1]?.prompt ?? [];
    expect(execute).not.toHaveBeenCalled();
    expect(findToolResult(retryPrompt, "call-unknown")).toBeDefined();
    expect(findToolResult(retryPrompt, "call-schema")).toBeDefined();
    expect(findToolResult(retryPrompt, "call-json")).toBeDefined();
  });
});
