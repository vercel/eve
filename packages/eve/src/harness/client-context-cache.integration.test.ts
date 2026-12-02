// @linux-only: prompt cache prefix across turns with client context; compiled from memory
import { jsonSchema, type LanguageModel } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import type { HarnessSession, StepResult } from "#harness/types.js";
import { attachClientContext } from "#internal/client-context.js";
import { createTestKernel } from "#internal/testing/kernel.js";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const usage = {
  inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 10, total: 10 },
  outputTokens: { reasoning: undefined, text: 2, total: 2 },
};

const finish = (unified: "stop" | "tool-calls"): StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage,
});

const textReply = (delta: string): StreamPart[] => [
  { id: "text", type: "text-start" },
  { delta, id: "text", type: "text-delta" },
  { id: "text", type: "text-end" },
  finish("stop"),
];

const fiveMinuteMarker = {
  anthropic: { cacheControl: { type: "ephemeral" } },
  bedrock: { cachePoint: { type: "default" } },
};

function stripMessageProviderOptions<T extends { readonly providerOptions?: unknown }>(
  messages: readonly T[],
) {
  return messages.map(({ providerOptions: _providerOptions, ...rest }) => rest);
}

async function untilStopped(result: StepResult): Promise<StepResult> {
  for (let steps = 0; typeof result.next === "function" && steps < 5; steps += 1) {
    result = await result.next(result.session);
  }
  return result;
}

describe("client context prompt caching", () => {
  it("preserves turn 1's durable prefix on turn 2 and marks the last durable message on Gateway Anthropic", async () => {
    const responses: StreamPart[][] = [
      [
        {
          input: '{"query":"billing"}',
          toolCallId: "call_1",
          toolName: "lookup",
          type: "tool-call",
        },
        finish("tool-calls"),
      ],
      textReply("First answer."),
      textReply("Second answer."),
    ];
    const model = new MockLanguageModelV4({
      doStream: async () => ({ stream: convertArrayToReadableStream(responses.shift() ?? []) }),
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway",
    });
    const runStep = createTestKernel({
      agent: { model: { id: "anthropic/claude-sonnet-4-5" } },
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map([
        [
          "lookup",
          {
            description: "Look up account data",
            execute: async () => ({ status: "ok" }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "lookup",
          },
        ],
      ]),
    });
    const initial: HarnessSession = {
      compaction: {},
      continuationToken: "http:client-context-cache",
      history: [],
      sessionId: "client-context-cache",
    };

    const afterTurn1 = await untilStopped(
      await runStep(
        initial,
        attachClientContext({ message: "First question." }, ["Client page: /dashboard"]),
      ),
    );
    const afterTurn2 = await untilStopped(
      await runStep(
        afterTurn1.session,
        attachClientContext({ message: "Second question." }, ["Client page: /billing"]),
      ),
    );

    expect(model.doStreamCalls).toHaveLength(3);
    const [turn1Step1, turn1Step2, turn2Step1] = model.doStreamCalls;

    for (const call of [turn1Step1!, turn1Step2!, turn2Step1!]) {
      expect(call.providerOptions).toMatchObject({
        gateway: { cacheAnchorMessageIndex: 0, caching: "auto" },
      });
    }

    const turn1Step1Durable = turn1Step1!.prompt.slice(0, -1);
    const turn1Step2Durable = turn1Step2!.prompt.slice(0, -1);
    const turn2Step1Durable = turn2Step1!.prompt.slice(0, -1);

    expect(turn1Step1!.prompt.at(-1)).toMatchObject({
      content: [{ text: "Client page: /dashboard", type: "text" }],
      providerOptions: undefined,
      role: "user",
    });
    expect(turn1Step1Durable.at(-1)).toMatchObject({
      content: [{ text: "First question.", type: "text" }],
      providerOptions: fiveMinuteMarker,
      role: "user",
    });

    expect(turn1Step2!.prompt.at(-1)).toMatchObject({
      content: [{ text: "Client page: /dashboard", type: "text" }],
      providerOptions: undefined,
      role: "user",
    });
    expect(turn1Step2Durable.at(-1)).toMatchObject({
      providerOptions: fiveMinuteMarker,
      role: "tool",
    });

    expect(turn2Step1!.prompt.at(-1)).toMatchObject({
      content: [{ text: "Client page: /billing", type: "text" }],
      providerOptions: undefined,
      role: "user",
    });
    expect(turn2Step1Durable.at(-1)).toMatchObject({
      content: [{ text: "Second question.", type: "text" }],
      providerOptions: fiveMinuteMarker,
      role: "user",
    });

    expect(
      stripMessageProviderOptions(turn1Step2Durable.slice(0, turn1Step1Durable.length)),
    ).toEqual(stripMessageProviderOptions(turn1Step1Durable));
    expect(
      stripMessageProviderOptions(turn2Step1Durable.slice(0, turn1Step2Durable.length)),
    ).toEqual(stripMessageProviderOptions(turn1Step2Durable));

    expect(JSON.stringify(afterTurn2.session.history)).not.toContain("Client page:");
  });
});
