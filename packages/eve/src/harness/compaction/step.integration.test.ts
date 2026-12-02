// @linux-only: compaction model calls
import { APICallError, jsonSchema } from "ai";
import { MockLanguageModelV3, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { forgetSessionLive, readDefinitionsState } from "#definitions/state.js";
import { evaluateValues } from "#definitions/step.js";
import type { DynamicContext } from "#dynamic/definition.js";
import * as compaction from "#harness/compaction/engine.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { eventsOf } from "#harness/publication.js";
import { sessionUsage, takeSessionUsageDelta } from "#harness/session-usage.js";
import type { HarnessSession, HarnessToolMap, StepFn } from "#harness/types.js";
import { estimateTokens } from "#harness/token-estimate.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { foldingHandler } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineDynamic as defineDynamicModel } from "#public/definitions/model.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { PublicAgentDynamicModelDefinition } from "#shared/agent-definition.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
type Prompt = Parameters<MockLanguageModelV3["doStream"]>[0]["prompt"];

afterEach(() => {
  vi.restoreAllMocks();
});

function streamOf(parts: readonly StreamPart[]): StreamResult {
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

const summaryStream = (): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { id: "summary", type: "text-start" },
    { delta: "Alice asked for the quarterly report.", id: "summary", type: "text-delta" },
    { id: "summary", type: "text-end" },
    {
      finishReason: { raw: undefined, unified: "stop" },
      type: "finish",
      usage: {
        inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 120, total: 120 },
        outputTokens: { reasoning: 0, text: 8, total: 8 },
      },
    },
  ]);

const finish = (unified: "stop" | "tool-calls", inputTokens = 50): StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage: {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: inputTokens, total: inputTokens },
    outputTokens: { reasoning: 0, text: 8, total: 8 },
  },
});
const answer = (): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { id: "reply", type: "text-start" },
    { delta: "The second claim cites two cases.", id: "reply", type: "text-delta" },
    { id: "reply", type: "text-end" },
    finish("stop"),
  ]);
const lookup = (preamble: string, inputTokens?: number): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { id: "preamble", type: "text-start" },
    { delta: preamble, id: "preamble", type: "text-delta" },
    { id: "preamble", type: "text-end" },
    { input: "{}", toolCallId: "lookup-1", toolName: "lookup", type: "tool-call" },
    finish("tool-calls", inputTokens),
  ]);
const lookupTool: HarnessToolDefinition = {
  description: "Looks up the sources.",
  execute: async () => "Two cases.",
  inputSchema: jsonSchema({ type: "object" }),
  name: "lookup",
};
const policyTool: HarnessToolDefinition = {
  ...lookupTool,
  description: "Protected policy. ".repeat(1_200),
};
const overThresholdAgent = {
  model: { contextWindowTokens: 20_000, id: "step-model" },
  thresholdPercent: 0.25,
};

async function untilTurnEnds(kernel: StepFn, session: HarnessSession, message: string) {
  let stepped = await kernel(session, { message });
  while (typeof stepped.next === "function") stepped = await stepped.next(stepped.session);
  return stepped;
}

function userTexts(prompt: Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
}

async function compactWith(
  model: MockLanguageModelV3,
  handleEvent: (events: readonly SessionEvent[]) => Promise<void> = async () => {},
  measurement: HarnessSession["compaction"] = {},
) {
  const session: HarnessSession = {
    compaction: measurement,
    continuationToken: "http:compaction-session",
    history: [
      { content: "Please prepare the quarterly report.", kind: "user", role: "user" },
      { content: "I started the report.", role: "assistant" },
      { content: "Thanks, keep going.", kind: "user", role: "user" },
    ],
    sessionId: "compaction-session",
  };
  return createTestKernel({
    agent: { model: { id: "summary-model" } },
    compactOnly: true,
    handleEvent: (publication) => handleEvent(eventsOf(publication)),
    resolveModel: async () => model,
    tools: new Map(),
  })(session, {});
}

describe("compaction summary call", () => {
  it("fails the compaction it opened when its summary model doesn't resolve", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnModel = new MockLanguageModelV3({ doStream: async () => summaryStream() });
    const events: SessionEvent[] = [];
    const result = await createTestKernel({
      agent: {
        compactionModel: { id: "compaction-model" },
        model: { contextWindowTokens: 2_000, id: "turn-model" },
        thresholdPercent: 1,
      },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async (reference) => {
        if (reference.id === "compaction-model") throw new Error("Unknown model: compaction-model");
        return turnModel;
      },
      tools: new Map(),
    })(
      {
        compaction: {},
        continuationToken: "http:unresolved-compaction-model",
        history: [
          { content: "Alice's brief. ".repeat(2_000), kind: "user", role: "user" },
          { content: "Noted.", role: "assistant" },
        ],
        sessionId: "unresolved-compaction-model",
      },
      { message: "Please continue." },
    );

    const changes = events.filter((event) => event.type.startsWith("context."));
    expect(changes).toMatchObject([
      { type: "context.started", data: { kind: "compaction" } },
      {
        type: "context.settled",
        data: { outcome: "failed", error: { code: "COMPACTION_FAILED" } },
      },
    ]);
    const owners = events.flatMap((event) =>
      event.type === "model.requested" ? [event.data.owner] : [],
    );
    expect(owners.every((owner) => !("changeId" in owner))).toBe(true);
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { outcome: "failed" },
    });
    expect(result.next).toBeNull();
  });

  it("keeps summary usage after a late compaction failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("Summary validation failed.");
    vi.spyOn(compaction, "compactMessages").mockImplementation(
      async (_messages, _config, summarize) => {
        await summarize({
          messages: [{ role: "user", content: "Summarize Alice's research notes." }],
          system: "",
        });
        throw error;
      },
    );
    const doStream = vi.fn(async () => summaryStream());
    const events: SessionEvent[] = [];
    const result = await createTestKernel({
      agent: { model: { contextWindowTokens: 2_000, id: "summary-model" }, thresholdPercent: 1 },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map(),
    })(
      {
        compaction: {},
        continuationToken: "http:late-compaction-failure",
        history: [{ content: "Earlier notes. ".repeat(2_000), kind: "user", role: "user" }],
        sessionId: "late-compaction-failure",
      },
      { message: "Please continue." },
    );

    expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120, outputTokens: 8 });
    expect(result.next).toBeNull();
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { outcome: "failed", error: { code: "MODEL_CALL_FAILED", message: error.message } },
    });
    expect(events.some((event) => event.type === "session.ended")).toBe(false);
    expect(doStream).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
    expect(events.filter((event) => event.type === "usage.recorded")).toMatchObject([
      { data: { usage: { inputTokens: 120, outputTokens: 8 } } },
    ]);
  });

  it("counts a blank automatic compaction summary in session usage, attributes, and limits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const blankSummary = vi.fn(async () =>
      streamOf([
        { type: "stream-start", warnings: [] },
        {
          finishReason: { raw: undefined, unified: "content-filter" },
          providerMetadata: { gateway: { cost: "0.02" } },
          type: "finish",
          usage: {
            inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 120, total: 120 },
            outputTokens: { reasoning: 0, text: 0, total: 0 },
          },
        },
      ]),
    );
    const setAttributes = vi.fn(async () => {});
    const events: SessionEvent[] = [];
    const history: HarnessModelMessage[] = [
      { content: "Earlier notes. ".repeat(2_000), kind: "user", role: "user" },
      { content: "Noted.", role: "assistant" },
    ];
    const kernel = createTestKernel({
      agent: { model: { contextWindowTokens: 2_000, id: "summary-model" }, thresholdPercent: 1 },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => new MockLanguageModelV3({ doStream: blankSummary }),
      sessionUsageLimit: ({ total }) => total.inputTokens >= 100,
      setAttributes,
      tools: new Map(),
    });

    const result = await kernel(
      {
        compaction: {},
        continuationToken: "http:auto-blank-summary",
        history,
        sessionId: "auto-blank-summary",
      },
      { message: "Please continue." },
    );

    expect(blankSummary).toHaveBeenCalledOnce();
    expect(result.next).toBeNull();
    expect(result.session.history.slice(0, 2)).toEqual(history);
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { outcome: "failed", error: { code: "MODEL_CALL_FAILED" } },
    });
    expect(events.filter((event) => event.type === "usage.recorded")).toMatchObject([
      { data: { usage: { costUsd: 0.02, inputTokens: 120, outputTokens: 0 } } },
    ]);
    expect(sessionUsage(result.session)).toMatchObject({
      costUsd: 0.02,
      inputTokens: 120,
      outputTokens: 0,
    });
    expect(takeSessionUsageDelta(result.session).delta).toMatchObject({
      costUsd: 0.02,
      inputTokens: 120,
      outputTokens: 0,
    });
    expect(setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        "$eve.cost_usd": 0.02,
        "$eve.input_tokens": 120,
        "$eve.output_tokens": 0,
      }),
    );

    events.length = 0;
    const followUp = await kernel(result.session, { message: "Try again." });

    expect(blankSummary).toHaveBeenCalledOnce();
    expect(followUp.next).toEqual({ done: true, output: "" });
    expect(events.find((event) => event.type === "session.ended")).toMatchObject({
      data: { error: { code: "SESSION_USAGE_LIMIT_REACHED" }, outcome: "failed" },
    });
  });

  it("disables prompt caching and cache routing on standalone compaction calls", async () => {
    const gatewayCalls: Array<Record<string, unknown> | undefined> = [];
    const gatewayModel = new MockLanguageModelV3({
      doStream: async ({ providerOptions }) => {
        gatewayCalls.push(providerOptions as Record<string, unknown> | undefined);
        return summaryStream();
      },
      modelId: "anthropic/claude-sonnet-5",
      provider: "gateway",
    });
    const gatewayOptions = {
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" }, thinking: { type: "adaptive" } },
      gateway: { cacheAnchorMessageIndex: 0, caching: "auto", order: ["anthropic"] },
    };
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:compaction-cache-hygiene",
      history: [
        { content: "Please prepare the quarterly report.", kind: "user", role: "user" },
        { content: "I started the report.", role: "assistant" },
      ],
      rootSessionId: "conv-compaction-hygiene",
      sessionId: "compaction-cache-hygiene",
    };

    await createTestKernel({
      agent: { model: { id: "anthropic/claude-sonnet-5", providerOptions: gatewayOptions } },
      compactOnly: true,
      resolveModel: async () => gatewayModel,
      tools: new Map(),
    })(session, {});

    expect(gatewayCalls).toEqual([
      {
        anthropic: { thinking: { type: "adaptive" } },
        gateway: {
          order: ["anthropic"],
          sessionAffinity: false,
          sessionId: "conv-compaction-hygiene",
        },
      },
    ]);
    expect(gatewayOptions.gateway.caching).toBe("auto");
  });

  it("compacts against the model's window when the agent alone is over the threshold", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const summaries = vi.fn(async () => summaryStream());
    const turnPrompts: Prompt[] = [];
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (system.includes("CONTEXT CHECKPOINT COMPACTION")) return await summaries();
        turnPrompts.push(prompt);
        return turnPrompts.length === 1 ? lookup("Let me check.", 12_000) : answer();
      },
    });
    const events: SessionEvent[] = [];
    const notes = "Earlier notes. ".repeat(4_000);

    const result = await untilTurnEnds(
      createTestKernel({
        agent: overThresholdAgent,
        handleEvent: async (publication) => void events.push(...eventsOf(publication)),
        resolveModel: async () => model,
        tools: new Map([["lookup", policyTool]]),
      }),
      {
        compaction: {},
        continuationToken: "http:agent-over-threshold",
        history: [
          { content: notes, kind: "user", role: "user" },
          { content: "Noted.", role: "assistant" },
        ],
        sessionId: "agent-over-threshold",
      },
      "Which sources back the second claim?",
    );

    expect(summaries).toHaveBeenCalledOnce();
    expect(turnPrompts).toHaveLength(2);
    for (const prompt of turnPrompts) {
      expect(JSON.stringify(prompt)).toContain("Alice asked for the quarterly report.");
      expect(JSON.stringify(prompt)).not.toContain("Earlier notes. Earlier notes.");
      expect(prompt).toContainEqual({
        content: [{ text: "Noted.", type: "text" }],
        role: "assistant",
      });
    }
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { outcome: "completed" },
    });
    expect(events.some((event) => event.type === "session.ended")).toBe(false);
    expect(result.next).toBeNull();
  });

  it("fails only the turn when the provider rejects the request as too long", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const summaries = vi.fn(async () => summaryStream());
    let turnCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (system.includes("CONTEXT CHECKPOINT COMPACTION")) return await summaries();
        if ((turnCalls += 1) > 1) return answer();
        throw new APICallError({
          isRetryable: false,
          message: "prompt is too long: 21000 tokens > 20000 maximum",
          requestBodyValues: {},
          statusCode: 400,
          url: "https://provider.example/v1/messages",
        });
      },
    });
    const events: SessionEvent[] = [];
    const kernel = createTestKernel({
      agent: overThresholdAgent,
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", policyTool]]),
    });

    const rejected = await untilTurnEnds(
      kernel,
      {
        compaction: {},
        continuationToken: "http:provider-too-long",
        history: [],
        sessionId: "provider-too-long",
      },
      "Please review Alice's contract.",
    );
    const followUp = await untilTurnEnds(kernel, rejected.session, "Please list its parties.");

    expect(summaries).not.toHaveBeenCalled();
    expect(turnCalls).toBe(2);
    expect(rejected.next).toBeNull();
    expect(followUp.next).toBeNull();
    expect(events.filter((event) => event.type === "turn.settled")).toMatchObject([
      {
        data: {
          outcome: "failed",
          error: {
            code: "MODEL_CALL_FAILED",
            message: "The request exceeds the model's context window.",
          },
        },
      },
      { data: { outcome: "completed" } },
    ]);
    expect(events.some((event) => event.type === "session.ended")).toBe(false);
  });

  it("recovers a multi-turn session by running reactive compaction on context overflow", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const summaries = vi.fn(async () => summaryStream());
    let turnCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (system.includes("CONTEXT CHECKPOINT COMPACTION")) return await summaries();
        if ((turnCalls += 1) === 1) {
          throw new APICallError({
            isRetryable: false,
            message: "prompt is too long: 21000 tokens > 20000 maximum",
            requestBodyValues: {},
            statusCode: 400,
            url: "https://provider.example/v1/messages",
          });
        }
        return answer();
      },
    });
    const events: SessionEvent[] = [];
    const kernel = createTestKernel({
      agent: overThresholdAgent,
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", policyTool]]),
    });

    const recovered = await untilTurnEnds(
      kernel,
      {
        compaction: {},
        continuationToken: "http:provider-overflow-recover",
        history: [
          { content: "Earlier request.", kind: "user", role: "user" },
          { content: "Earlier detailed response.", role: "assistant" },
        ],
        sessionId: "provider-overflow-recover",
      },
      "Continue the task.",
    );

    expect(summaries).toHaveBeenCalledTimes(1);
    expect(turnCalls).toBe(2);
    expect(recovered.next).toBeNull();
    expect(events.filter((event) => event.type === "turn.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
  });

  it("continues automatically when a reply stops with finishReason length", async () => {
    let turnCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        if ((turnCalls += 1) === 1) {
          return streamOf([
            { type: "stream-start", warnings: [] },
            { id: "cut", type: "text-start" },
            { delta: "First, install the dependency:", id: "cut", type: "text-delta" },
            { id: "cut", type: "text-end" },
            {
              finishReason: { raw: undefined, unified: "length" },
              type: "finish",
              usage: {
                inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 50, total: 50 },
                outputTokens: { reasoning: 0, text: 8, total: 8 },
              },
            },
          ]);
        }
        return answer();
      },
    });
    const events: SessionEvent[] = [];
    const kernel = createTestKernel({
      agent: overThresholdAgent,
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", lookupTool]]),
    });

    const completed = await untilTurnEnds(
      kernel,
      {
        compaction: {},
        continuationToken: "http:length-continue",
        history: [],
        sessionId: "length-continue",
      },
      "Finish the task.",
    );

    expect(turnCalls).toBe(2);
    expect(completed.next).toBeNull();
    expect(events.filter((event) => event.type === "turn.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
  });

  it("retries compaction summary with a lowered maxOutputTokens cap when rejected", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const summaryCaps: (number | undefined)[] = [];
    const model = new MockLanguageModelV3({
      doStream: async ({ maxOutputTokens, prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (system.includes("CONTEXT CHECKPOINT COMPACTION")) {
          summaryCaps.push(maxOutputTokens);
          if (summaryCaps.length === 1) {
            throw new APICallError({
              isRetryable: false,
              message: "max_tokens must be at most 4096",
              requestBodyValues: {},
              statusCode: 400,
              url: "https://provider.example/v1/messages",
            });
          }
          return summaryStream();
        }
        return answer();
      },
    });
    const events: SessionEvent[] = [];
    const kernel = createTestKernel({
      agent: { model: { contextWindowTokens: 40_000, id: "step-model" }, thresholdPercent: 0.25 },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", lookupTool]]),
    });

    const completed = await untilTurnEnds(
      kernel,
      {
        compaction: {},
        continuationToken: "http:compaction-max-output-retry",
        history: [
          { content: "Earlier context ".repeat(2_000), kind: "user", role: "user" },
          { content: "Earlier detailed response ".repeat(2_000), role: "assistant" },
        ],
        sessionId: "compaction-max-output-retry",
      },
      "Continue.",
    );

    expect(summaryCaps).toEqual([8_192, 4_096]);
    expect(completed.next).toBeNull();
    expect(events.filter((event) => event.type === "turn.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
  });

  it("fails the turn and keeps the history when the summary call stays rate limited", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnCalls = vi.fn(async () => answer());
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (!system.includes("CONTEXT CHECKPOINT COMPACTION")) return await turnCalls();
        throw new APICallError({
          isRetryable: false,
          message: "Too Many Requests",
          requestBodyValues: {},
          statusCode: 429,
          url: "https://provider.example/v1/messages",
        });
      },
    });
    const history: HarnessModelMessage[] = [
      { content: `Read this brief. ${"lorem ipsum ".repeat(1_500)}`, kind: "user", role: "user" },
      { content: "I read the brief.", role: "assistant" },
    ];
    const events: SessionEvent[] = [];

    const result = await contextStorage.run(new ContextContainer(), async () => {
      let stepped = await createTestKernel({
        agent: { model: { contextWindowTokens: 2_000, id: "step-model" }, thresholdPercent: 1 },
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        resolveModel: async () => model,
        tools: new Map(),
      })(
        {
          compaction: {},
          continuationToken: "http:rate-limited-compaction",
          history,
          sessionId: "rate-limited-compaction",
        },
        { message: "Which sources back the second claim?" },
      );
      while (typeof stepped.next === "function") stepped = await stepped.next(stepped.session);
      return stepped;
    });

    expect(turnCalls).not.toHaveBeenCalled();
    expect(result.next).toBeNull();
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: { outcome: "failed", error: { code: "MODEL_CALL_FAILED" } },
    });
    expect(events.some((event) => event.type === "session.ended")).toBe(false);
    expect(result.session.history.slice(0, 2)).toEqual(history);
  });

  it("fails only the turn when protected request context alone exceeds the model's window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const doStream = vi.fn(async () => answer());
    const events: SessionEvent[] = [];
    const result = await createTestKernel({
      agent: { model: { contextWindowTokens: 2_000, id: "summary-model" }, thresholdPercent: 0.5 },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map([
        [
          "policy_lookup",
          {
            description: "Protected policy. ".repeat(1_000),
            execute: async () => ({}),
            inputSchema: jsonSchema({ type: "object" }),
            name: "policy_lookup",
          },
        ],
      ]),
    })(
      {
        compaction: {},
        continuationToken: "http:fixed-part-over-window",
        history: [],
        sessionId: "fixed-part-over-window",
      },
      { message: "Please continue." },
    );

    expect(doStream).not.toHaveBeenCalled();
    expect(events.some((event) => event.type.startsWith("context."))).toBe(false);
    expect(events.find((event) => event.type === "turn.settled")).toMatchObject({
      data: {
        outcome: "failed",
        error: {
          code: "COMPACTION_FAILED",
          message: expect.stringContaining("~2000-token context window"),
        },
      },
    });
    expect(events.some((event) => event.type === "session.ended")).toBe(false);
    expect(result.next).toBeNull();
  });

  it("settles a failed manual compaction and its summary run exactly once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const model = new MockLanguageModelV3({
      doStream: async () =>
        streamOf([
          { type: "stream-start", warnings: [] },
          { type: "error", error: new Error("The summary request is invalid.") },
        ]),
    });
    const events: SessionEvent[] = [];
    const checker = createStreamChecker();
    const at = "2026-10-21T00:00:00.000Z";
    checker.check({ at, facts: [{ type: "session.started", data: {} }] }, 0);
    const issues: unknown[] = [];
    let position = 1;
    const result = await compactWith(model, async (facts) => {
      events.push(...facts);
      issues.push(...checker.check({ at, facts }, position++));
    });

    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
    expect(events.filter((event) => event.type === "model.settled")).toHaveLength(1);
    expect(issues).toEqual([]);
    expect(result.session.history).toHaveLength(3);
  });

  it("streams a manual summary and counts its usage outside any turn", async () => {
    const doGenerate = vi.fn(async () => {
      throw new Error("Stream must be set to true");
    });
    const model = new MockLanguageModelV3({
      doGenerate,
      doStream: async () => summaryStream(),
    });

    const result = await compactWith(model);

    expect(doGenerate).not.toHaveBeenCalled();
    expect(result.session.history).toContainEqual({
      content: "Alice asked for the quarterly report.",
      role: "assistant",
    });
    expect(sessionUsage(result.session)).toMatchObject({
      inputTokens: 120,
      outputTokens: 8,
    });
    expect(takeSessionUsageDelta(result.session).delta).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("compacts before switching back when the model's stale measurement undercounts appended JSON", async () => {
    const history: HarnessModelMessage[] = [
      { content: "Alice requested a report.", kind: "user", role: "user" },
      { content: "I will collect the records.", role: "assistant" },
      { content: "Please include Bob's records.", kind: "user", role: "user" },
      { content: "I will include them.", role: "assistant" },
      ...Array.from({ length: 10 }, (_, index): HarnessModelMessage[] => [
        {
          content: [
            { type: "tool-call", toolCallId: `records-${index}`, toolName: "lookup", input: {} },
          ],
          role: "assistant",
        },
        {
          content: [
            {
              type: "tool-result",
              toolCallId: `records-${index}`,
              toolName: "lookup",
              output: { type: "json", value: { records: '{"id":123,"value":456},'.repeat(1_500) } },
            },
          ],
          role: "tool",
        },
      ]).flat(),
    ];
    let measurement = compaction.withPromptMeasurement(
      {},
      {
        inputTokens: 10_000,
        modelId: "model-a",
        promptMessageCount: 4,
      },
    );
    measurement = compaction.withPromptMeasurement(measurement, {
      inputTokens: 185_000,
      modelId: "model-b",
      promptMessageCount: 24,
    });
    expect(estimateTokens(history.slice(4))).toBeGreaterThan(90_000);
    expect(estimateTokens(history.slice(4))).toBeLessThan(110_000);
    const events: SessionEvent[] = [];
    let compactedBeforeCall = false;
    const turnCalls = vi.fn(async () => {
      compactedBeforeCall = events.some(
        (event) => event.type === "context.settled" && event.data.outcome === "completed",
      );
      return answer();
    });
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        return system.includes("CONTEXT CHECKPOINT COMPACTION") ? summaryStream() : turnCalls();
      },
    });

    const result = await createTestKernel({
      agent: { model: { contextWindowTokens: 200_000, id: "model-a" } },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", lookupTool]]),
    })(
      {
        compaction: measurement,
        continuationToken: "http:stale-model-measurement",
        history,
        sessionId: "stale-model-measurement",
      },
      { message: "Please summarize Alice and Bob's records." },
    );

    const change = events.find((event) => event.type === "context.started");
    expect(change?.data.trigger?.inputTokens).toBeGreaterThanOrEqual(185_000);
    expect(compactedBeforeCall).toBe(true);
    expect(turnCalls).toHaveBeenCalledOnce();
    expect(estimateTokens(result.session.history)).toBeLessThan(estimateTokens(history));
  });

  it("reserves the selected model's envelope when manually compacting after a model switch", async () => {
    const summary = "Alice prepared the quarterly report. ".repeat(2_000);
    const model = new MockLanguageModelV3({
      doStream: async () =>
        streamOf([
          { type: "stream-start", warnings: [] },
          { id: "summary", type: "text-start" },
          { delta: summary, id: "summary", type: "text-delta" },
          { id: "summary", type: "text-end" },
          finish("stop"),
        ]),
    });
    let measurement = compaction.withPromptMeasurement(
      {},
      {
        inputTokens: 90_040,
        modelId: "summary-model",
        promptMessageCount: 3,
        requestEnvelopeTokens: 90_000,
      },
    );
    measurement = compaction.withPromptMeasurement(measurement, {
      inputTokens: 41,
      modelId: "other-model",
      promptMessageCount: 3,
      requestEnvelopeTokens: 1,
    });

    const result = await compactWith(model, undefined, measurement);

    expect(result.session.history[1]).toMatchObject({ role: "assistant" });
    expect(JSON.stringify(result.session.history)).toContain("Alice prepared");
    expect(estimateTokens(result.session.history)).toBeLessThanOrEqual(10_000);
  });

  it("retries a transient stream failure like a model step", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(
        streamOf([
          { type: "stream-start", warnings: [] },
          { error: { message: "Overloaded", type: "overloaded_error" }, type: "error" },
        ]),
      )
      .mockImplementation(async () => summaryStream());

    const result = await compactWith(new MockLanguageModelV3({ doStream }));

    expect(doStream).toHaveBeenCalledTimes(2);
    expect(result.session.history).toContainEqual({
      content: "Alice asked for the quarterly report.",
      role: "assistant",
    });
  });

  it("keeps the history but counts the call when the model returns a blank summary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const model = new MockLanguageModelV3({
      doStream: async () =>
        streamOf([
          { type: "stream-start", warnings: [] },
          {
            finishReason: { raw: undefined, unified: "content-filter" },
            type: "finish",
            usage: {
              inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 120, total: 120 },
              outputTokens: { reasoning: 0, text: 0, total: 0 },
            },
          },
        ]),
    });

    const result = await compactWith(model);

    expect(result.session.history).toHaveLength(3);
    expect(JSON.stringify(result.session.history)).not.toContain("context.compaction");
    expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120 });
  });
});

describe("announcements after a compaction during a turn", () => {
  it("announces the catalog again before the turn's question, not after it", async () => {
    const question = "Which sources back the second claim?";
    const requests: string[][] = [];
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const system = prompt[0]?.role === "system" ? prompt[0].content : "";
        if (system.includes("CONTEXT CHECKPOINT COMPACTION")) return summaryStream();
        requests.push(userTexts(prompt));
        return requests.length === 1
          ? lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`)
          : answer();
      },
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:announcement-compaction-session",
      history: [],
      sessionId: "announcement-compaction-session",
    };
    const tools: HarnessToolMap = new Map([
      ["lookup", lookupTool],
      ["refund_invoice", { ...lookupTool, deferred: true, name: "refund_invoice" }],
    ]);

    await contextStorage.run(new ContextContainer(), async () => {
      let stepped = await createTestKernel({
        agent: { model: { contextWindowTokens: 2_000, id: "step-model" }, thresholdPercent: 1 },
        handleEvent: foldingHandler(),
        resolveModel: async () => model,
        tools,
      })(session, { message: question });
      while (typeof stepped.next === "function") stepped = await stepped.next(stepped.session);
    });

    const catalog = expect.stringContaining("eve__search");
    expect(requests).toEqual([
      [catalog, question],
      ["Summary of our conversation so far:", catalog, question],
    ]);
  });
});

function dynamicModelAgent(input: {
  readonly compactionModel?: { readonly id: string };
  readonly dynamicTool?: (ctx: DynamicContext) => unknown;
  readonly model: PublicAgentDynamicModelDefinition;
}): SessionAgent {
  const sourceId = "agent.ts";
  return fromCompiledBundle({
    graph: { nodesByNodeId: new Map() },
    modelMetadata: async () => ({}),
    moduleMap: {
      nodes: {
        root: {
          modules: {
            [sourceId]: {
              default: defineAgent({ model: input.model } as never),
            },
          },
        },
      },
    },
    nodeId: "root",
    resolvedAgent: {
      config: {},
      definitions:
        input.dynamicTool === undefined
          ? []
          : [
              {
                evaluate: input.dynamicTool,
                kind: "tool",
                logicalPath: "tools/unused.ts",
                slug: "unused",
                sourceId: "tools/unused.ts",
              },
            ],
      instructions: [],
      skills: [],
    },
    subagentRegistry: { dynamicResolvers: [], preparedTools: [], subagentsByName: new Map() },
    toolRegistry: { toolsByName: new Map() },
    turnAgent: {
      compactionModel: input.compactionModel,
      dynamicModel: { exportName: "default", logicalPath: sourceId, sourceId },
      id: "agent",
    },
  } as never);
}

const COMPACT_HISTORY: HarnessModelMessage[] = [
  { content: "Please prepare the quarterly report.", kind: "user", role: "user" },
  { content: "I started the report.", role: "assistant" },
  { content: "Thanks, keep going.", kind: "user", role: "user" },
];

describe("between-turn compaction with dynamic models", () => {
  it("evaluates a dynamic model with no persisted slot and leaves unrelated dynamic definitions unevaluated", async () => {
    const modelEvaluations: number[] = [];
    const dynamicTool = vi.fn(() => null);
    const model = new MockLanguageModelV3({ doStream: async () => summaryStream() });
    const events: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "dynamic-compact-fresh");
    ctx.set(
      SessionAgentKey,
      dynamicModelAgent({
        dynamicTool,
        model: defineDynamicModel(async (evalCtx) => {
          modelEvaluations.push((await evalCtx.messages()).length);
          return { model: "openai/dynamic-model", modelContextWindowTokens: 20_000 };
        }),
      }),
    );

    const result = await contextStorage.run(ctx, () =>
      createTestKernel({
        agent: { model: { id: "unused-static" } },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        resolveModel: async (reference) => {
          expect(reference.id).toBe("openai/dynamic-model");
          return model;
        },
        tools: new Map(),
      })(
        {
          compaction: {},
          continuationToken: "http:dynamic-compact-fresh",
          history: COMPACT_HISTORY,
          sessionId: "dynamic-compact-fresh",
        },
        {},
      ),
    );

    expect(modelEvaluations).toEqual([COMPACT_HISTORY.length]);
    expect(dynamicTool).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(events.filter((event) => event.type === "delivery.settled")).toMatchObject([
      { data: { outcome: "applied" } },
    ]);
    expect(result.session.history).toContainEqual({
      content: "Alice asked for the quarterly report.",
      role: "assistant",
    });
    expect(readDefinitionsState(ctx).slots["model:agent"]).toMatchObject({
      value: { reference: { contextWindowTokens: 20_000, id: "openai/dynamic-model" } },
    });
  });

  it("re-evaluates a cold live dynamic model with conversation history", async () => {
    const seenMessages: number[] = [];
    const liveModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Cold live summary."),
        modelId: "live-model",
        provider: "eve-test",
      }),
    );
    const ctx = new ContextContainer();
    const sessionId = "dynamic-compact-cold-live";
    ctx.set(SessionIdKey, sessionId);
    enterSessionProjection(ctx, undefined);
    ctx.set(
      SessionAgentKey,
      dynamicModelAgent({
        model: defineDynamicModel(async (evalCtx) => {
          seenMessages.push((await evalCtx.messages()).length);
          return { model: liveModel, modelContextWindowTokens: 20_000 };
        }),
      }),
    );
    await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: COMPACT_HISTORY }));
    expect(readDefinitionsState(ctx).slots["model:agent"]?.live).toBe(true);

    forgetSessionLive(sessionId);
    const resolveModel = vi.fn(async () => {
      throw new Error("resolveModel should not be called for a live dynamic model");
    });
    const events: SessionEvent[] = [];
    const result = await contextStorage.run(ctx, () =>
      createTestKernel({
        agent: { model: { id: "unused-static" } },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        resolveModel,
        tools: new Map(),
      })(
        {
          compaction: {},
          continuationToken: `http:${sessionId}`,
          history: COMPACT_HISTORY,
          sessionId,
        },
        {},
      ),
    );

    expect(resolveModel).not.toHaveBeenCalled();
    expect(seenMessages).toEqual([COMPACT_HISTORY.length, COMPACT_HISTORY.length]);
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(result.session.history).toContainEqual({
      content: "Cold live summary.",
      role: "assistant",
    });
  });

  it("uses compaction.model for summarization while still resolving the dynamic turn model", async () => {
    const turnStream = vi.fn(async () => summaryStream());
    const compactionStream = vi.fn(async () => summaryStream());
    const turnModel = new MockLanguageModelV3({
      doStream: turnStream,
      modelId: "turn-model",
      provider: "openai",
    });
    const compactionModel = new MockLanguageModelV3({
      doStream: compactionStream,
      modelId: "compaction-model",
      provider: "anthropic",
    });
    const events: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "dynamic-compact-override");
    ctx.set(
      SessionAgentKey,
      dynamicModelAgent({
        compactionModel: { id: "anthropic/compaction-model" },
        model: defineDynamicModel(() => ({
          model: "openai/turn-model",
          modelContextWindowTokens: 20_000,
        })),
      }),
    );

    await contextStorage.run(ctx, () =>
      createTestKernel({
        agent: { model: { id: "unused-static" } },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        resolveModel: async (reference) =>
          reference.id === "anthropic/compaction-model" ? compactionModel : turnModel,
        tools: new Map(),
      })(
        {
          compaction: {},
          continuationToken: "http:dynamic-compact-override",
          history: COMPACT_HISTORY,
          sessionId: "dynamic-compact-override",
        },
        {},
      ),
    );

    expect(turnStream).not.toHaveBeenCalled();
    expect(compactionStream).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "model.started")).toMatchObject([
      { data: { modelId: "anthropic/compaction-model" } },
    ]);
    expect(events.filter((event) => event.type === "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
  });

  it("settles the compact delivery as failed when the dynamic model throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const choose = vi.fn(() => {
      throw new Error("Dynamic model router unavailable.");
    });
    const events: SessionEvent[] = [];
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "dynamic-compact-error");
    ctx.set(
      SessionAgentKey,
      dynamicModelAgent({
        model: defineDynamicModel(choose),
      }),
    );

    const result = await contextStorage.run(ctx, () =>
      createTestKernel({
        agent: { model: { id: "unused-static" } },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        resolveModel: async () =>
          new MockLanguageModelV3({ doStream: async () => summaryStream() }),
        tools: new Map(),
      })(
        {
          compaction: {},
          continuationToken: "http:dynamic-compact-error",
          history: COMPACT_HISTORY,
          sessionId: "dynamic-compact-error",
        },
        {},
      ),
    );

    expect(choose).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "delivery.settled")).toMatchObject([
      { data: { outcome: "failed", reason: "compaction-failed" } },
    ]);
    expect(events.some((event) => event.type.startsWith("context."))).toBe(false);
    expect(result.session.history).toEqual(COMPACT_HISTORY);
  });
});
