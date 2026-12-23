import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { agentContentsOf } from "#compiler/stack/compiled-agent.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { dynamicEntriesOf } from "#definitions/cached-slot.js";
import { resolveStep, type HarnessStack } from "#definitions/harness/stack.js";
import { defineDynamic, type DynamicContext } from "#dynamic/definition.js";
import { withPromptMeasurement } from "#execution/compaction/engine.js";
import * as compaction from "#execution/compaction/strategies/default-engine.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { sessionUsage, takeSessionUsageDelta } from "#harness/session-usage.js";
import type { HarnessSession, HarnessToolMap, StepFn } from "#harness/types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { createCompactionHarness } from "#execution/compaction/strategies/default.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type {
  PublicAgentDynamicCompactionModelDefinition,
  PublicAgentDynamicModelDefinition,
} from "#shared/agent-definition.js";
import { CompactionOverflowError } from "#shared/compaction.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactContext,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";
import { filterEventsByType } from "#testing/events.js";
import { catalogFloorLayerFor } from "#compiler/stack/catalog.js";
import { createRuntimeDirectoryHarness } from "#compiler/stack/default-runtime-harness.js";
import { stackOf } from "#definitions/harness/stack.js";
import { createBareStepRunner, type BareStepRunnerConfig } from "#testing/bare-core-session.js";
import { streamChunks, textStreamResult, type EdgeStreamResult } from "#testing/scripted-model.js";
import { foldingHandler } from "#testing/session-machine.js";
import { defineTool } from "#tools/definition.js";

type Prompt = LanguageModelV4CallOptions["prompt"];

const SUMMARIZER_SYSTEM = "CONTEXT CHECKPOINT COMPACTION. You write handoff summaries.";
const COMPACT_HISTORY: HarnessModelMessage[] = [
  { content: "Please prepare the quarterly report.", kind: "user", role: "user" },
  { content: "I started the report.", role: "assistant" },
  { content: "Thanks, keep going.", kind: "user", role: "user" },
];

const checkpointOf = (summary: string) => compaction.checkpointHead(summary) as EveModelMessage[];

const isCompactionSystem = (prompt: Prompt) =>
  prompt[0]?.role === "system" && prompt[0].content.includes("CONTEXT CHECKPOINT COMPACTION");

const summaryStream = (): EdgeStreamResult =>
  textStreamResult("Alice asked for the quarterly report.", { inputTokens: 120, outputTokens: 8 });

const answer = (): EdgeStreamResult =>
  textStreamResult("The second claim cites two cases.", { inputTokens: 50, outputTokens: 8 });

const finish = (
  unified: "content-filter" | "stop" | "tool-calls",
  inputTokens = 50,
  outputTokens = 8,
): Extract<LanguageModelV4StreamPart, { type: "finish" }> => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage: {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: inputTokens, total: inputTokens },
    outputTokens: { reasoning: 0, text: outputTokens, total: outputTokens },
  },
});

const lookup = (preamble: string, inputTokens?: number): EdgeStreamResult =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    { id: "preamble", type: "text-start" },
    { delta: preamble, id: "preamble", type: "text-delta" },
    { id: "preamble", type: "text-end" },
    { input: "{}", toolCallId: "lookup-1", toolName: "lookup", type: "tool-call" },
    finish("tool-calls", inputTokens),
  ]);

const apiError = (
  message: string,
  extra?: {
    readonly isRetryable?: boolean;
    readonly responseBody?: string;
    readonly statusCode?: number;
    readonly url?: string;
  },
) =>
  new APICallError({
    isRetryable: extra?.isRetryable ?? false,
    message,
    requestBodyValues: {},
    ...(extra?.responseBody !== undefined && { responseBody: extra.responseBody }),
    statusCode: extra?.statusCode ?? 400,
    url: extra?.url ?? "https://provider.example/v1/messages",
  });

const mockModel = (
  doStream: MockLanguageModelV4["doStream"],
  extra?: {
    readonly doGenerate?: MockLanguageModelV4["doGenerate"];
    readonly modelId?: string;
    readonly provider?: string;
  },
) => new MockLanguageModelV4({ doStream, ...extra });

const sessionOf = (
  sessionId: string,
  history: readonly HarnessModelMessage[] = [],
  extra?: Partial<HarnessSession>,
): HarnessSession => ({
  compaction: {},
  continuationToken: `http:${sessionId}`,
  history: [...history],
  sessionId,
  ...extra,
});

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

async function summarizeWith(
  ctx: HarnessCompactContext,
  messages: readonly EveModelMessage[],
  options: { readonly prompt?: string; readonly system?: string } = {},
): Promise<string> {
  const { text } = await ctx.call({
    ...(options.system !== undefined && {
      instructions: options.system === "" ? [] : options.system,
    }),
    messages: [
      ...messages,
      {
        content: options.prompt ?? "Write a handoff summary for the next model.",
        kind: "context.compaction",
        role: "user",
      },
    ],
  });
  return text;
}

async function untilTurnEnds(kernel: StepFn, session: HarnessSession, message: string) {
  let stepped = await kernel(session, { message });
  while (stepped.outcome.kind === "continue") stepped = await kernel(stepped.session);
  return stepped;
}

const userTexts = (prompt: Prompt): string[] =>
  prompt.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );

function checkedEvents(input: { readonly started: boolean } = { started: true }) {
  const events: SessionEvent[] = [];
  const issues: unknown[] = [];
  const checker = createStreamChecker();
  const at = "2026-10-28T00:00:00.000Z";
  if (input.started) checker.check({ at, facts: [{ type: "session.started", data: {} }] }, 0);
  let position = input.started ? 1 : 0;
  const handle = async (facts: readonly SessionEvent[]) => {
    events.push(...facts);
    issues.push(...checker.check({ at, facts }, position++));
  };
  return { events, handle, issues };
}

async function compactWith(
  model: MockLanguageModelV4,
  handleEvent: (events: readonly SessionEvent[]) => Promise<void> = async () => {},
  compactionStrategy?: Harness | HarnessCompactionStrategy,
  measurement: HarnessSession["compaction"] = {},
) {
  return createBareStepRunner({
    agent: { compactionStrategy, model: { id: "summary-model" } },
    compactOnly: true,
    handleEvent: (publication) => handleEvent(eventsOf(publication)),
    resolveModel: async () => model,
    tools: new Map(),
  })(sessionOf("compaction-session", COMPACT_HISTORY, { compaction: measurement }), {});
}

async function runKernelStep(
  config: Omit<BareStepRunnerConfig, "handleEvent" | "tools"> & { readonly tools?: HarnessToolMap },
  session: HarnessSession,
  message?: string,
  options?: { readonly finishTurn?: boolean },
) {
  const events: SessionEvent[] = [];
  const kernel = createBareStepRunner({
    ...config,
    handleEvent: async (publication) => void events.push(...eventsOf(publication)),
    tools: config.tools ?? new Map(),
  });
  const result =
    message === undefined
      ? await kernel(session, {})
      : options?.finishTurn === true
        ? await untilTurnEnds(kernel, session, message)
        : await kernel(session, { message });
  return { events, kernel, result };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("compaction summary call", () => {
  it("fails the compaction it opened when its summary model doesn't resolve", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnModel = mockModel(async () => summaryStream());
    const { events, result } = await runKernelStep(
      {
        agent: {
          compactionModel: { id: "compaction-model" },
          model: { contextWindowTokens: 2_000, id: "turn-model" },
          thresholdPercent: 1,
        },
        resolveModel: async (reference) => {
          if (reference.id === "compaction-model")
            throw new Error("Unknown model: compaction-model");
          return turnModel;
        },
      },
      sessionOf("unresolved-compaction-model", [
        { content: "Alice's brief. ".repeat(2_000), kind: "user", role: "user" },
        { content: "Noted.", role: "assistant" },
      ]),
      "Please continue.",
    );

    expect(events.filter((e) => e.type.startsWith("context."))).toMatchObject([
      { type: "context.started", data: { kind: "compaction" } },
      {
        type: "context.settled",
        data: { outcome: "failed", error: { code: "COMPACTION_FAILED" } },
      },
    ]);
    expect(
      filterEventsByType(events, "model.requested").every((e) => !("changeId" in e.data.owner)),
    ).toBe(true);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "failed" },
    });
    expect(result.outcome.kind).not.toBe("continue");
  });

  it("doesn't resolve compaction.model when the strategy keeps the history", async () => {
    const turnModel = mockModel(async () => answer());
    const resolved: string[] = [];
    const { events } = await runKernelStep(
      {
        agent: {
          compactionModel: { id: "compaction-model" },
          model: { contextWindowTokens: 2_000, id: "turn-model" },
        },
        resolveModel: async (reference) => {
          resolved.push(reference.id);
          if (reference.id === "compaction-model")
            throw new Error("Unknown model: compaction-model");
          return turnModel;
        },
      },
      sessionOf("lazy-compaction-model", [
        { content: "Alice's brief.", kind: "user", role: "user" },
        { content: "Noted.", role: "assistant" },
      ]),
      "Please continue.",
    );

    expect(resolved).not.toContain("compaction-model");
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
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
    const setAttributes = vi.fn(async () => {});
    const { events, result } = await runKernelStep(
      {
        agent: { model: { contextWindowTokens: 2_000, id: "summary-model" }, thresholdPercent: 1 },
        resolveModel: async () => mockModel(doStream),
        setAttributes,
      },
      sessionOf("late-compaction-failure", [
        { content: "Earlier notes. ".repeat(2_000), kind: "user", role: "user" },
      ]),
      "Please continue.",
    );

    expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120, outputTokens: 8 });
    expect(result.outcome.kind).not.toBe("continue");
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "failed", error: { code: "MODEL_CALL_FAILED", message: error.message } },
    });
    expect(filterEventsByType(events, "session.ended")).toHaveLength(0);
    expect(doStream).toHaveBeenCalledOnce();
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
    expect(filterEventsByType(events, "usage.recorded")).toMatchObject([
      { data: { usage: { inputTokens: 120, outputTokens: 8 } } },
    ]);
    expect(setAttributes).toHaveBeenCalledOnce();
    expect(setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ "$eve.input_tokens": 120, "$eve.output_tokens": 8 }),
    );
  });

  it("disables prompt caching and cache routing on standalone compaction calls", async () => {
    const gatewayCalls: Array<Record<string, unknown> | undefined> = [];
    const gatewayModel = mockModel(
      async ({ providerOptions }) => {
        gatewayCalls.push(providerOptions as Record<string, unknown> | undefined);
        return summaryStream();
      },
      { modelId: "anthropic/claude-sonnet-4-5", provider: "gateway" },
    );
    const gatewayOptions = {
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" }, thinking: { type: "adaptive" } },
      gateway: { cacheAnchorMessageIndex: 0, caching: "auto", order: ["anthropic"] },
    };

    await runKernelStep(
      {
        agent: { model: { id: "anthropic/claude-sonnet-4-5", providerOptions: gatewayOptions } },
        compactOnly: true,
        resolveModel: async () => gatewayModel,
      },
      sessionOf("compaction-cache-hygiene", COMPACT_HISTORY.slice(0, 2), {
        rootSessionId: "conv-compaction-hygiene",
      }),
    );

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

  it.each([
    { compactionModel: undefined, label: "turn model" },
    { compactionModel: { id: "compaction-model" }, label: "compaction model" },
  ])("turns reasoning off on a summary call to the $label", async ({ compactionModel }) => {
    const reasoning: unknown[] = [];
    const model = mockModel(async (options) => {
      reasoning.push((options as { reasoning?: unknown }).reasoning);
      return summaryStream();
    });

    await runKernelStep(
      {
        agent: {
          compactionModel,
          model: { id: "turn-model", reasoning: "high" },
          reasoning: "high",
        },
        compactOnly: true,
        resolveModel: async () => model,
      },
      sessionOf("compaction-reasoning", COMPACT_HISTORY),
    );

    expect(reasoning).toEqual(["none"]);
  });

  it.each([{ tags: ["purpose:summary"] }, { tags: ["purpose:summary", "agent:support"] }])(
    "preserves the agent tag alongside strategy Gateway tags $tags",
    async ({ tags }) => {
      const sentTags: unknown[] = [];
      const summaryModel = mockModel(
        async ({ providerOptions }) => {
          sentTags.push(providerOptions?.gateway?.tags);
          return summaryStream();
        },
        { modelId: "openai/gpt-5-mini", provider: "gateway" },
      );
      const strategy: HarnessCompactionStrategy = async (ctx) => {
        if (!ctx.requested) return;
        const { text } = await ctx.call({
          messages: [
            ...ctx.history.slice(0, -1),
            { content: "Summarize.", kind: "context.compaction", role: "user" },
          ],
          model: summaryModel as never,
          providerOptions: { gateway: { tags } },
        });
        return [...checkpointOf(text), ...ctx.history.slice(-1)];
      };

      await runKernelStep(
        {
          agent: {
            compactionStrategy: strategy,
            model: { gatewayAgentTag: true, id: "anthropic/claude-sonnet-5" },
          },
          compactOnly: true,
          resolveModel: async () => summaryModel,
          runtimeIdentity: { agentId: "support", agentName: "support", eveVersion: "0.0.0" },
        },
        sessionOf("compaction-agent-tag", COMPACT_HISTORY),
      );

      expect(sentTags).toEqual([["purpose:summary", "agent:support"]]);
    },
  );

  it("compacts against the model's window when the agent alone is over the threshold", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const summaries = vi.fn(async () => summaryStream());
    const turnPrompts: Prompt[] = [];
    const model = mockModel(async ({ prompt }) => {
      if (isCompactionSystem(prompt)) return await summaries();
      turnPrompts.push(prompt);
      return turnPrompts.length === 1 ? lookup("Let me check.", 12_000) : answer();
    });

    const { events, result } = await runKernelStep(
      {
        agent: overThresholdAgent,
        resolveModel: async () => model,
        tools: new Map([["lookup", policyTool]]),
      },
      sessionOf("agent-over-threshold", [
        { content: "Earlier notes. ".repeat(4_000), kind: "user", role: "user" },
        { content: "Noted.", role: "assistant" },
      ]),
      "Which sources back the second claim?",
      { finishTurn: true },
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
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
    expect(filterEventsByType(events, "session.ended")).toHaveLength(0);
    expect(result.outcome.kind).not.toBe("continue");
  });

  it("fails only the turn when the provider rejects the request as too long", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const summaries = vi.fn(async () => summaryStream());
    let turnCalls = 0;
    const model = mockModel(async ({ prompt }) => {
      if (isCompactionSystem(prompt)) return await summaries();
      if ((turnCalls += 1) > 2) return answer();
      throw apiError("prompt is too long: 21000 tokens > 20000 maximum");
    });

    const {
      events,
      kernel,
      result: rejected,
    } = await runKernelStep(
      {
        agent: overThresholdAgent,
        resolveModel: async () => model,
        tools: new Map([["lookup", policyTool]]),
      },
      sessionOf("provider-too-long"),
      "Please review Alice's contract.",
      { finishTurn: true },
    );
    const followUp = await untilTurnEnds(kernel, rejected.session, "Please list its parties.");

    expect(summaries).toHaveBeenCalledOnce();
    expect(turnCalls).toBe(3);
    expect(rejected.outcome.kind).not.toBe("continue");
    expect(followUp.outcome.kind).not.toBe("continue");
    expect(filterEventsByType(events, "turn.settled")).toMatchObject([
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
    expect(filterEventsByType(events, "session.ended")).toHaveLength(0);
  });

  it("retries compaction summary with a lowered maxOutputTokens cap when rejected", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const summaryCaps: (number | undefined)[] = [];
    const model = mockModel(async ({ maxOutputTokens, prompt }) => {
      if (isCompactionSystem(prompt)) {
        summaryCaps.push(maxOutputTokens);
        if (summaryCaps.length === 1) throw apiError("max_tokens must be at most 4096");
        return summaryStream();
      }
      return answer();
    });

    const { events, result: completed } = await runKernelStep(
      {
        agent: { model: { contextWindowTokens: 40_000, id: "step-model" }, thresholdPercent: 0.25 },
        resolveModel: async () => model,
        tools: new Map([["lookup", lookupTool]]),
      },
      sessionOf("compaction-max-output-retry", [
        { content: "Earlier context ".repeat(2_000), kind: "user", role: "user" },
        { content: "Earlier detailed response ".repeat(2_000), role: "assistant" },
      ]),
      "Continue.",
      { finishTurn: true },
    );

    expect(summaryCaps).toEqual([8_192, 4_096]);
    expect(completed.outcome.kind).not.toBe("continue");
    expect(filterEventsByType(events, "turn.settled")).toMatchObject([
      { data: { outcome: "completed" } },
    ]);
  });

  it("fails only the turn when protected request context alone exceeds the model's window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const doStream = vi.fn(async () => answer());
    const { events, result } = await runKernelStep(
      {
        agent: {
          model: { contextWindowTokens: 2_000, id: "summary-model" },
          thresholdPercent: 0.5,
        },
        resolveModel: async () => mockModel(doStream),
        tools: new Map([
          [
            "policy_lookup",
            {
              ...lookupTool,
              description: "Protected policy. ".repeat(1_000),
              execute: async () => ({}),
              name: "policy_lookup",
            },
          ],
        ]),
      },
      sessionOf("fixed-part-over-window"),
      "Please continue.",
    );

    expect(doStream).not.toHaveBeenCalled();
    expect(events.some((event) => event.type.startsWith("context."))).toBe(false);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: {
        outcome: "failed",
        error: {
          code: "COMPACTION_FAILED",
          message: expect.stringContaining("~2000-token context window"),
        },
      },
    });
    expect(filterEventsByType(events, "session.ended")).toHaveLength(0);
    expect(result.outcome.kind).not.toBe("continue");
  });

  it("settles a failed manual compaction and its summary run exactly once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const model = mockModel(async () =>
      streamChunks([
        { type: "stream-start", warnings: [] },
        { type: "error", error: new Error("The summary request is invalid.") },
      ]),
    );
    const { events, handle, issues } = checkedEvents();

    const result = await compactWith(model, handle);

    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
    expect(filterEventsByType(events, "model.settled")).toHaveLength(1);
    expect(issues).toEqual([]);
    expect(result.session.history).toHaveLength(3);
  });

  it("streams a manual summary and counts its usage outside any turn", async () => {
    const doGenerate = vi.fn(async () => {
      throw new Error("Stream must be set to true");
    });
    const result = await compactWith(mockModel(async () => summaryStream(), { doGenerate }));

    expect(doGenerate).not.toHaveBeenCalled();
    expect(result.session.history).toContainEqual(
      checkpointOf("Alice asked for the quarterly report.")[0],
    );
    expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120, outputTokens: 8 });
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
      ...Array.from({ length: 8 }, (_, index): HarnessModelMessage[] => [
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
    let measurement = withPromptMeasurement(
      {},
      { inputTokens: 10_000, modelId: "model-a", promptMessageCount: 4 },
    );
    measurement = withPromptMeasurement(measurement, {
      inputTokens: 185_000,
      modelId: "model-b",
      promptMessageCount: 20,
    });
    expect(10_000 + estimateTokens(history.slice(4))).toBeLessThan(180_000);
    const events: SessionEvent[] = [];
    let compactedBeforeCall = false;
    const turnCalls = vi.fn(async () => {
      compactedBeforeCall = filterEventsByType(events, "context.settled").some(
        (event) => event.data.outcome === "completed",
      );
      return answer();
    });
    const model = mockModel(async ({ prompt }) =>
      isCompactionSystem(prompt) ? summaryStream() : turnCalls(),
    );

    const result = await createBareStepRunner({
      agent: { model: { contextWindowTokens: 200_000, id: "model-a" } },
      handleEvent: async (publication) => void events.push(...eventsOf(publication)),
      resolveModel: async () => model,
      tools: new Map([["lookup", lookupTool]]),
    })(sessionOf("stale-model-measurement", history, { compaction: measurement }), {
      message: "Please summarize Alice and Bob's records.",
    });

    expect(
      filterEventsByType(events, "context.started")[0]?.data.trigger?.inputTokens,
    ).toBeGreaterThanOrEqual(185_000);
    expect(compactedBeforeCall).toBe(true);
    expect(turnCalls).toHaveBeenCalledOnce();
    expect(estimateTokens(result.session.history)).toBeLessThan(estimateTokens(history));
  });

  it("compacts a dense tool result before the next model request exceeds its window", async () => {
    const payload = {
      records: Array.from({ length: 1_500 }, (_, i) => ({
        id: 339731 + i,
        value: 584113 + i * 113,
      })),
    };
    const last = payload.records.at(-1)!;
    const rejected = vi.fn();
    const model = mockModel(async ({ prompt }) => {
      if (isCompactionSystem(prompt)) return summaryStream();
      const serialized = JSON.stringify(prompt);
      if (serialized.includes(JSON.stringify(last))) {
        rejected();
        throw apiError("prompt is too long: 15005 tokens > 14000 maximum");
      }
      return prompt.some(({ role }) => role === "tool") ||
        serialized.includes("Alice asked for the quarterly report.")
        ? answer()
        : lookup("Let me check.");
    });

    const { events } = await runKernelStep(
      {
        agent: { model: { contextWindowTokens: 14_000, id: "dense-json" } },
        resolveModel: async () => model,
        tools: new Map([["lookup", { ...lookupTool, execute: async () => payload }]]),
      },
      sessionOf("dense-json"),
      "Look up the records and summarize them.",
      { finishTurn: true },
    );

    expect(rejected).not.toHaveBeenCalled();
    expect(filterEventsByType(events, "context.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
  });

  it("reserves the selected model's envelope when manually compacting after a model switch", async () => {
    let measurement = withPromptMeasurement(
      {},
      {
        inputTokens: 90_040,
        modelId: "summary-model",
        promptMessageCount: 3,
        requestEnvelopeTokens: 90_000,
      },
    );
    measurement = withPromptMeasurement(measurement, {
      inputTokens: 41,
      modelId: "other-model",
      promptMessageCount: 3,
      requestEnvelopeTokens: 1,
    });
    const fixed: number[] = [];

    await compactWith(
      mockModel(async () => summaryStream()),
      undefined,
      (ctx) => {
        fixed.push(ctx.fixedTokens);
        return undefined;
      },
      measurement,
    );

    expect(fixed).toHaveLength(1);
    expect(fixed[0]).toBeGreaterThanOrEqual(90_000);
  });

  it("retries a transient stream failure like a model step", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(
        streamChunks([
          { type: "stream-start", warnings: [] },
          { error: { message: "Overloaded", type: "overloaded_error" }, type: "error" },
        ]),
      )
      .mockImplementation(async () => summaryStream());

    const result = await compactWith(mockModel(doStream));

    expect(doStream).toHaveBeenCalledTimes(2);
    expect(result.session.history).toContainEqual(
      checkpointOf("Alice asked for the quarterly report.")[0],
    );
  });

  it("records the model the AI Gateway served on the summary run", async () => {
    const events: SessionEvent[] = [];
    const model = mockModel(async () =>
      streamChunks([
        { type: "stream-start", warnings: [] },
        { id: "summary", type: "text-start" },
        { delta: "Alice asked for the quarterly report.", id: "summary", type: "text-delta" },
        { id: "summary", type: "text-end" },
        {
          ...finish("stop", 120, 8),
          providerMetadata: { gateway: { routing: { canonicalSlug: "openai/gpt-6.2-sol" } } },
        },
      ]),
    );

    await compactWith(model, async (facts) => void events.push(...facts));

    expect(filterEventsByType(events, "model.settled")[0]?.data).toMatchObject({
      outcome: "completed",
      responseModelId: "openai/gpt-6.2-sol",
    });
  });

  it.each([
    { text: "", summary: "blank" },
    { text: "Alice started preparing the", summary: "partial" },
  ])(
    "keeps the original history and counts usage for a filtered $summary summary",
    async ({ text }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const events: SessionEvent[] = [];
      const model = mockModel(async () =>
        streamChunks([
          { type: "stream-start", warnings: [] },
          ...(text === ""
            ? []
            : ([
                { type: "text-start", id: "summary" },
                { type: "text-delta", id: "summary", delta: text },
                { type: "text-end", id: "summary" },
              ] as const)),
          finish("content-filter", 120, 5),
        ]),
      );

      const result = await compactWith(model, async (facts) => void events.push(...facts));

      expect(result.session.history).toEqual(COMPACT_HISTORY);
      expect(filterEventsByType(events, "context.settled")).toMatchObject([
        { data: { kind: "compaction", outcome: "failed" } },
      ]);
      expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120 });
    },
  );
});

describe("announcements after a compaction during a turn", () => {
  const deferredTools: HarnessToolMap = new Map([
    ["lookup", lookupTool],
    ["refund_invoice", { ...lookupTool, deferred: true, name: "refund_invoice" }],
  ]);
  const catalogLayers = [
    ...stackOf([{ harness: createRuntimeDirectoryHarness(), label: "eve.directory" }]).layers,
    catalogFloorLayerFor(),
  ];
  const catalog = expect.stringContaining("eve__search");

  it("announces the catalog again before the turn's question, not after it", async () => {
    const question = "Which sources back the second claim?";
    const requests: string[][] = [];
    const model = mockModel(async ({ prompt }) => {
      if (isCompactionSystem(prompt)) return summaryStream();
      requests.push(userTexts(prompt));
      return requests.length === 1
        ? lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`)
        : answer();
    });

    await contextStorage.run(new ContextContainer(), () =>
      untilTurnEnds(
        createBareStepRunner({
          agent: { model: { contextWindowTokens: 2_000, id: "step-model" }, thresholdPercent: 1 },
          extraLayers: catalogLayers,
          handleEvent: foldingHandler(),
          resolveModel: async () => model,
          tools: deferredTools,
        }),
        sessionOf("announcement-compaction-session"),
        question,
      ),
    );

    expect(requests).toEqual([
      [catalog, question],
      [expect.stringMatching(/^Summary of our conversation so far:/), catalog, question],
    ]);
  });

  it("announces the catalog again on the next turn when a strategy dropped it", async () => {
    const requests: string[][] = [];
    const model = mockModel(async ({ prompt }) => {
      if (isCompactionSystem(prompt)) return summaryStream();
      requests.push(userTexts(prompt));
      return answer();
    });
    const dropsAnnouncements: HarnessCompactionStrategy = async (ctx) => {
      const { history } = ctx;
      const compacted = history.some((m) => m.role === "user" && m.kind === "context.compaction");
      if (compacted || !history.some((message) => message.role === "assistant")) return undefined;
      const summary = await summarizeWith(ctx, history, { system: SUMMARIZER_SYSTEM });
      return [
        ...checkpointOf(summary),
        ...history.filter((m) => m.role === "user" && m.kind === "user").slice(-1),
      ];
    };

    await contextStorage.run(new ContextContainer(), async () => {
      const kernel = createBareStepRunner({
        agent: {
          compactionStrategy: dropsAnnouncements,
          model: { contextWindowTokens: 20_000, id: "step-model" },
        },
        extraLayers: catalogLayers,
        handleEvent: foldingHandler(),
        resolveModel: async () => model,
        tools: deferredTools,
      });
      const first = await untilTurnEnds(
        kernel,
        sessionOf("announcement-turn-end"),
        "Which sources back the first claim?",
      );
      await untilTurnEnds(kernel, first.session, "And the second?");
    });

    expect(requests).toEqual([
      [catalog, "Which sources back the first claim?"],
      [expect.stringMatching(/^Summary of our conversation so far:/), catalog, "And the second?"],
    ]);
  });
});

async function dynamicModelStack(input: {
  readonly compactionModel?: { readonly id: string };
  readonly definitions?: readonly {
    readonly evaluate: (ctx: DynamicContext) => unknown;
    readonly kind: "instructions" | "tool";
    readonly slug: string;
  }[];
  readonly dynamicCompactionModel?: PublicAgentDynamicCompactionModelDefinition;
  readonly harness?: Harness;
  readonly model: PublicAgentDynamicModelDefinition;
}): Promise<HarnessStack> {
  const sourceId = "agent.ts";
  return buildAgentStack(
    await agentContentsOf({
      graph: { nodesByNodeId: new Map() },
      modelMetadata: async () => ({}),
      nodeId: "root",
      resolvedAgent: {
        config: {
          ...(input.dynamicCompactionModel !== undefined && {
            compaction: { dynamicModel: input.dynamicCompactionModel },
          }),
          ...(input.harness !== undefined && {
            experimental: { harness: input.harness },
          }),
        },
        definitions: (input.definitions ?? []).map((definition) => {
          const path = `${definition.kind === "tool" ? "tools" : "instructions"}/${definition.slug}.ts`;
          return { ...definition, logicalPath: path, sourceId: path };
        }),
        instructions: [],
        skills: [],
      },
      subagentRegistry: { dynamicResolvers: [], preparedTools: [], subagentsByName: new Map() },
      toolRegistry: { toolsByName: new Map() },
      turnAgent: {
        compactionModel: input.compactionModel,
        dynamicModel: {
          definition: input.model,
          exportName: "default",
          logicalPath: sourceId,
          sourceId,
        },
        id: "agent",
      },
    } as never),
  );
}

describe("between-turn compaction with dynamic models", () => {
  async function compactDynamicModel(input: {
    readonly ctx?: ContextContainer;
    readonly harness: HarnessStack;
    readonly resolveModel: NonNullable<Parameters<typeof createBareStepRunner>[0]["resolveModel"]>;
    readonly sessionId: string;
  }) {
    const events: SessionEvent[] = [];
    const ctx = input.ctx ?? new ContextContainer();
    ctx.set(SessionIdKey, input.sessionId);
    const result = await contextStorage.run(ctx, () =>
      createBareStepRunner({
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void events.push(event)),
        harness: input.harness,
        resolveModel: input.resolveModel,
        tools: new Map(),
      })(sessionOf(input.sessionId, COMPACT_HISTORY), {}),
    );
    return { ctx, events, result };
  }

  it("evaluates a dynamic model with no persisted slot and leaves unrelated dynamic definitions unevaluated", async () => {
    const modelEvaluations: number[] = [];
    const dynamicTool = vi.fn(() => null);
    const model = mockModel(async () => summaryStream());
    const harness = await dynamicModelStack({
      definitions: [{ evaluate: dynamicTool, kind: "tool", slug: "unused" }],
      model: defineDynamicModel(async (evalCtx) => {
        modelEvaluations.push((await evalCtx.messages()).length);
        return { model: "openai/dynamic-model", modelContextWindowTokens: 20_000 };
      }),
    });
    const resolvedIds: string[] = [];

    const { ctx, events, result } = await compactDynamicModel({
      harness,
      resolveModel: async (reference) => {
        resolvedIds.push(reference.id);
        return model;
      },
      sessionId: "dynamic-compact-fresh",
    });

    expect(resolvedIds).toEqual(["openai/dynamic-model"]);
    expect(modelEvaluations).toEqual([COMPACT_HISTORY.length]);
    expect(dynamicTool).not.toHaveBeenCalled();
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(filterEventsByType(events, "delivery.settled")).toMatchObject([
      { data: { outcome: "applied" } },
    ]);
    expect(result.session.history).toContainEqual(
      checkpointOf("Alice asked for the quarterly report.")[0],
    );
    expect(dynamicEntriesOf(ctx, "model").find((e) => e.id === "model:agent")?.slot).toMatchObject({
      value: { reference: { contextWindowTokens: 20_000, id: "openai/dynamic-model" } },
    });
  });

  it("re-evaluates a cold live dynamic model with conversation history", async () => {
    const seenMessages: number[] = [];
    const liveModel = markMockModel(
      mockModel(async () => textStreamResult("Cold live summary."), {
        modelId: "live-model",
        provider: "eve-test",
      }),
    );
    const sessionId = "dynamic-compact-cold-live";
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, sessionId);
    enterSessionProjection(ctx, undefined);
    const harness = await dynamicModelStack({
      model: defineDynamicModel(async (evalCtx) => {
        seenMessages.push((await evalCtx.messages()).length);
        return { model: liveModel, modelContextWindowTokens: 20_000 };
      }),
    });
    await contextStorage.run(ctx, () =>
      resolveStep(
        { config: { harness }, ctx, finalReplyOnly: false, session: { rootSessionId: sessionId } },
        { evaluate: { conversation: COMPACT_HISTORY } },
      ),
    );
    expect(dynamicEntriesOf(ctx, "model").find((e) => e.id === "model:agent")?.slot?.live).toBe(
      true,
    );
    const resolveModel = vi.fn(async () => {
      throw new Error("resolveModel should not be called for a live dynamic model");
    });
    const { events, result } = await compactDynamicModel({ ctx, harness, resolveModel, sessionId });

    expect(resolveModel).not.toHaveBeenCalled();
    expect(seenMessages).toEqual([COMPACT_HISTORY.length, COMPACT_HISTORY.length]);
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(result.session.history).toContainEqual(checkpointOf("Cold live summary.")[0]);
  });

  it("uses compaction.model for summarization while still resolving the dynamic turn model", async () => {
    const turnStream = vi.fn(async () => summaryStream());
    const compactionStream = vi.fn(async () => summaryStream());
    const turnModel = mockModel(turnStream, { modelId: "turn-model", provider: "openai" });
    const compactionModel = mockModel(compactionStream, {
      modelId: "compaction-model",
      provider: "anthropic",
    });
    const harness = await dynamicModelStack({
      compactionModel: { id: "anthropic/compaction-model" },
      model: defineDynamicModel(() => ({
        model: "openai/turn-model",
        modelContextWindowTokens: 20_000,
      })),
    });

    const { events } = await compactDynamicModel({
      harness,
      resolveModel: async (reference) =>
        reference.id === "anthropic/compaction-model" ? compactionModel : turnModel,
      sessionId: "dynamic-compact-override",
    });

    expect(turnStream).not.toHaveBeenCalled();
    expect(compactionStream).toHaveBeenCalledOnce();
    expect(filterEventsByType(events, "model.started")).toMatchObject([
      { data: { modelId: "anthropic/compaction-model" } },
    ]);
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
  });

  it("settles the compact delivery as failed when the dynamic model throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const choose = vi.fn(() => {
      throw new Error("Dynamic model router unavailable.");
    });
    const harness = await dynamicModelStack({ model: defineDynamicModel(choose) });

    const { events, result } = await compactDynamicModel({
      harness,
      resolveModel: async () => mockModel(async () => summaryStream()),
      sessionId: "dynamic-compact-error",
    });

    expect(choose).toHaveBeenCalledOnce();
    expect(filterEventsByType(events, "delivery.settled")).toMatchObject([
      { data: { outcome: "failed", reason: "compaction-failed" } },
    ]);
    expect(events.some((event) => event.type.startsWith("context."))).toBe(false);
    expect(result.session.history).toEqual(COMPACT_HISTORY);
  });

  function createNativeAndSummaryModels() {
    const turnCalls: { readonly isNative: boolean; readonly isSummary: boolean }[] = [];
    const summaryCalls: {
      readonly custom?: unknown;
      readonly isNative: boolean;
      readonly isSummary: boolean;
    }[] = [];
    const nativeRecordStream = (): EdgeStreamResult =>
      streamChunks([
        { type: "stream-start", warnings: [] },
        {
          kind: "openai.compaction",
          providerMetadata: { openai: { encryptedContent: "enc_native_record" } },
          type: "custom",
        },
        finish("stop", 120, 8),
      ]);
    const makeTurnModel = () =>
      markMockModel(
        mockModel(
          async ({ prompt, providerOptions }) => {
            const isNative = providerOptions?.openai?.compactionTrigger === true;
            turnCalls.push({ isNative, isSummary: isCompactionSystem(prompt) });
            return isNative ? nativeRecordStream() : summaryStream();
          },
          { modelId: "gpt-5.4", provider: "openai.responses" },
        ),
      );
    const makeAnthropicModel = () =>
      markMockModel(
        mockModel(
          async ({ prompt, providerOptions }) => {
            summaryCalls.push({
              custom: providerOptions?.custom,
              isNative: providerOptions?.openai?.compactionTrigger === true,
              isSummary: isCompactionSystem(prompt),
            });
            return summaryStream();
          },
          { modelId: "claude-haiku-4.5", provider: "anthropic" },
        ),
      );
    return { makeAnthropicModel, makeTurnModel, summaryCalls, turnCalls };
  }

  it("summarizes as text without triggering native compaction when defineHarness({ model }) adds modelOptions over a dynamic compaction.model", async () => {
    const { makeAnthropicModel, makeTurnModel, summaryCalls, turnCalls } =
      createNativeAndSummaryModels();
    const optionsHarness = defineHarness({
      model: async (modelCtx, below) => {
        const lower = await below();
        if (modelCtx.purpose !== "compaction" || lower === undefined) return lower;
        const model =
          typeof lower === "object" && lower !== null && "model" in lower ? lower.model : lower;
        return {
          model,
          modelOptions: { providerOptions: { custom: { compacted: true } } },
        };
      },
    });

    const turnModelA = makeTurnModel();
    const anthropicModel = makeAnthropicModel();
    const anthropicHarness = await dynamicModelStack({
      dynamicCompactionModel: defineDynamic(() => ({
        model: anthropicModel,
        modelContextWindowTokens: 200_000,
      })),
      harness: optionsHarness,
      model: defineDynamicModel(() => ({
        model: turnModelA,
        modelContextWindowTokens: 200_000,
      })),
    });

    const anthropicRun = await compactDynamicModel({
      harness: anthropicHarness,
      resolveModel: async () => turnModelA,
      sessionId: "dynamic-compaction-harness-anthropic",
    });

    expect(turnCalls).toEqual([]);
    expect(summaryCalls).toEqual([
      { custom: { compacted: true }, isNative: false, isSummary: true },
    ]);
    expect(anthropicRun.result.session.history[0]).toMatchObject({ kind: "context.compaction" });

    const turnModelB = makeTurnModel();
    const nullHarness = await dynamicModelStack({
      dynamicCompactionModel: defineDynamic(() => null),
      harness: optionsHarness,
      model: defineDynamicModel(() => ({
        model: turnModelB,
        modelContextWindowTokens: 200_000,
      })),
    });

    const nullRun = await compactDynamicModel({
      harness: nullHarness,
      resolveModel: async () => turnModelB,
      sessionId: "dynamic-compaction-harness-null",
    });

    expect(turnCalls).toEqual([{ isNative: false, isSummary: true }]);
    expect(nullRun.result.session.history[0]).toMatchObject({ kind: "context.compaction" });
    expect(JSON.stringify(nullRun.result.session.history)).not.toContain("openai.compaction");
  });

  it("rechecks evaluated dynamic compaction.model before allowing native compaction when a read-mode layer preserves the turn model", async () => {
    const { makeAnthropicModel, makeTurnModel, summaryCalls, turnCalls } =
      createNativeAndSummaryModels();
    const withReadModeTurnLayer = (base: HarnessStack): HarnessStack => ({
      ...base,
      layers: [
        {
          id: "test.compaction-options",
          label: "test#compaction-options",
          async resolveModel(run, below) {
            if (run.where.model?.purpose !== "compaction") return await below();
            const lower = await below();
            const baseChoice =
              lower ??
              (run.where.model.turnModel === undefined
                ? undefined
                : {
                    ...(run.where.model.turnLiveModel !== undefined && {
                      model: run.where.model.turnLiveModel,
                    }),
                    reference: run.where.model.turnModel,
                  });
            if (baseChoice === undefined) return undefined;
            return {
              ...baseChoice,
              reference: {
                ...baseChoice.reference,
                providerOptions: {
                  ...baseChoice.reference.providerOptions,
                  custom: { compacted: true },
                },
              },
            };
          },
        },
        ...base.layers,
      ],
    });

    const turnModelA = makeTurnModel();
    const anthropicModel = makeAnthropicModel();
    const anthropicHarness = withReadModeTurnLayer(
      await dynamicModelStack({
        dynamicCompactionModel: defineDynamic(() => ({
          model: anthropicModel,
          modelContextWindowTokens: 200_000,
        })),
        model: defineDynamicModel(() => ({
          model: turnModelA,
          modelContextWindowTokens: 200_000,
        })),
      }),
    );

    const anthropicRun = await compactDynamicModel({
      harness: anthropicHarness,
      resolveModel: async () => turnModelA,
      sessionId: "dynamic-compaction-read-layer-anthropic",
    });

    expect(turnCalls).toEqual([]);
    expect(summaryCalls).toEqual([
      { custom: { compacted: true }, isNative: false, isSummary: true },
    ]);
    expect(anthropicRun.result.session.history[0]).toMatchObject({ kind: "context.compaction" });

    const turnModelB = makeTurnModel();
    const nullHarness = withReadModeTurnLayer(
      await dynamicModelStack({
        dynamicCompactionModel: defineDynamic(() => null),
        model: defineDynamicModel(() => ({
          model: turnModelB,
          modelContextWindowTokens: 200_000,
        })),
      }),
    );

    const nullRun = await compactDynamicModel({
      harness: nullHarness,
      resolveModel: async () => turnModelB,
      sessionId: "dynamic-compaction-read-layer-null",
    });

    expect(turnCalls).toEqual([{ isNative: false, isSummary: true }]);
    expect(nullRun.result.session.history[0]).toMatchObject({ kind: "context.compaction" });
    expect(JSON.stringify(nullRun.result.session.history)).not.toContain("openai.compaction");
  });

  it("enforces Gateway zero-data-retention only on dynamic compaction.model selections, leaving static and turn-model compaction unchanged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const zdrOptions = { gateway: { zeroDataRetention: true } };

    const directTurnModel = markMockModel(
      mockModel(async () => summaryStream(), {
        modelId: "claude-sonnet-4.6",
        provider: "anthropic",
      }),
    );
    const turnOnlyEvents: SessionEvent[] = [];
    const turnOnlyResult = await contextStorage.run(new ContextContainer(), () =>
      createBareStepRunner({
        agent: {
          model: {
            contextWindowTokens: 200_000,
            id: "anthropic/claude-sonnet-4.6",
            providerOptions: zdrOptions,
          },
        },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void turnOnlyEvents.push(event)),
        resolveModel: async () => directTurnModel,
        tools: new Map(),
      })(sessionOf("zdr-direct-turn", COMPACT_HISTORY), {}),
    );
    expect(filterEventsByType(turnOnlyEvents, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(turnOnlyResult.session.history[0]).toMatchObject({ kind: "context.compaction" });

    const directStaticModel = markMockModel(
      mockModel(async () => summaryStream(), {
        modelId: "claude-haiku-4.5",
        provider: "anthropic",
      }),
    );
    const staticEvents: SessionEvent[] = [];
    const staticResult = await contextStorage.run(new ContextContainer(), () =>
      createBareStepRunner({
        agent: {
          compactionModel: {
            contextWindowTokens: 200_000,
            id: "anthropic/claude-haiku-4.5",
            providerOptions: zdrOptions,
            sourceField: "compaction.model",
          },
          model: {
            contextWindowTokens: 200_000,
            id: "anthropic/claude-sonnet-4.6",
            providerOptions: zdrOptions,
          },
        },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void staticEvents.push(event)),
        resolveModel: async (ref) =>
          ref.sourceField === "compaction.model" ? directStaticModel : directTurnModel,
        tools: new Map(),
      })(sessionOf("zdr-direct-static", COMPACT_HISTORY), {}),
    );
    expect(filterEventsByType(staticEvents, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(staticResult.session.history[0]).toMatchObject({ kind: "context.compaction" });

    const gatewayTurnModel = markMockModel(
      mockModel(async () => summaryStream(), {
        modelId: "anthropic/claude-sonnet-4.6",
        provider: "gateway",
      }),
    );
    const dynamicDirectModel = markMockModel(
      mockModel(async () => summaryStream(), {
        modelId: "claude-haiku-4.5",
        provider: "anthropic",
      }),
    );
    const dynamicHarness = await dynamicModelStack({
      dynamicCompactionModel: defineDynamic(() => ({
        model: dynamicDirectModel,
        modelContextWindowTokens: 200_000,
      })),
      model: defineDynamicModel(() => ({
        model: gatewayTurnModel,
        modelContextWindowTokens: 200_000,
        modelOptions: { providerOptions: zdrOptions },
      })),
    });

    const dynamicRun = await compactDynamicModel({
      harness: dynamicHarness,
      resolveModel: async () => gatewayTurnModel,
      sessionId: "zdr-dynamic-direct-rejected",
    });
    expect(filterEventsByType(dynamicRun.events, "context.settled")).toMatchObject([
      {
        data: {
          error: { message: "Use AI Gateway for zero-data-retention compaction." },
          kind: "compaction",
          outcome: "failed",
        },
      },
    ]);
    expect(dynamicDirectModel.doStreamCalls).toHaveLength(0);
    expect(dynamicRun.result.session.history).toEqual(COMPACT_HISTORY);
  });
});

describe("an authored compaction strategy", () => {
  it("rewrites the history with its own summary when a client calls session.compact(), billed to the change's summary run", async () => {
    const prompts: string[] = [];
    const model = mockModel(async ({ prompt }) => {
      prompts.push(prompt[0]?.role === "system" ? prompt[0].content : "");
      return summaryStream();
    });
    const seen: Pick<HarnessCompactContext, "overflow" | "requested">[] = [];
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      seen.push({ overflow: ctx.overflow, requested: ctx.requested });
      const summary = await summarizeWith(ctx, ctx.history.slice(0, -1), {
        system: `${SUMMARIZER_SYSTEM} Name the report Alice asked for.`,
      });
      return [...checkpointOf(summary), ...ctx.history.slice(-1)];
    };
    const { events, handle, issues } = checkedEvents();

    const result = await compactWith(model, handle, strategy);

    expect(seen).toEqual([{ overflow: false, requested: true }]);
    expect(prompts).toEqual([expect.stringContaining("Name the report Alice asked for.")]);
    expect(result.session.history).toEqual([
      checkpointOf("Alice asked for the quarterly report.")[0],
      { content: "Thanks, keep going.", kind: "user", role: "user" },
    ]);
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(sessionUsage(result.session)).toMatchObject({ inputTokens: 120, outputTokens: 8 });
    expect(issues).toEqual([]);
  });

  it("hands a strategy the open sandbox without starting one unless it asks to", async () => {
    const opened = { name: "open-sandbox" } as never;
    const get = vi.fn(async () => opened);
    const seen: unknown[] = [];
    let getCallsBeforeStart = -1;
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      seen.push(await ctx.getSandbox?.());
      getCallsBeforeStart = get.mock.calls.length;
      seen.push(await ctx.getSandbox?.({ start: true }));
      return undefined;
    };
    const container = new ContextContainer();
    container.setVirtualContext(SandboxKey, { get, peek: () => null } as never);

    await contextStorage.run(container, () =>
      compactWith(
        mockModel(async () => summaryStream()),
        undefined,
        strategy,
      ),
    );

    expect(getCallsBeforeStart).toBe(0);
    expect(seen).toEqual([undefined, opened]);
    expect(get).toHaveBeenCalledOnce();
  });

  it("runs eve's default when the author passes createCompactionHarness()", async () => {
    const result = await compactWith(
      mockModel(async () => summaryStream()),
      async () => {},
      createCompactionHarness(),
    );

    expect(result.session.history).toContainEqual(
      checkpointOf("Alice asked for the quarterly report.")[0],
    );
  });

  it("leaves the agent's provider options off a model the strategy names for a call", async () => {
    const seen: unknown[] = [];
    const model = mockModel(async ({ providerOptions }) => {
      seen.push(providerOptions);
      return summaryStream();
    });
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      const { text } = await ctx.call({ messages: [...ctx.history], model: "other-model" });
      return [...checkpointOf(text), ...ctx.history.slice(-1)];
    };

    await runKernelStep(
      {
        agent: {
          compactionStrategy: strategy,
          model: { id: "summary-model", providerOptions: { openai: { store: false } } },
        },
        compactOnly: true,
        resolveModel: async () => model,
      },
      sessionOf("provider-options", COMPACT_HISTORY),
    );

    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0] ?? {})).not.toContain('"store"');
  });

  it("retries a compaction call without inline images when the provider rejects one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const prompts: string[] = [];
    const model = mockModel(async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      if (prompts.length === 1)
        throw apiError("messages.0.content.1.image: image exceeds 5 MB maximum");
      return summaryStream();
    });
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      const summary = await summarizeWith(ctx, ctx.history.slice(0, -1));
      return [...checkpointOf(summary), ...ctx.history.slice(-1)];
    };

    const { result } = await runKernelStep(
      {
        agent: { compactionStrategy: strategy, model: { id: "summary-model" } },
        compactOnly: true,
        resolveModel: async () => model,
      },
      sessionOf("compaction-image-retry", [
        {
          content: [
            { text: "Please review this chart.", type: "text" },
            { data: "iVBORw0KGgo=", filename: "chart.png", mediaType: "image/png", type: "file" },
          ],
          kind: "user",
          role: "user",
        },
        { content: "I reviewed the chart.", role: "assistant" },
        { content: "Thanks, keep going.", kind: "user", role: "user" },
      ]),
    );

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('"type":"file"');
    expect(prompts[1]).not.toContain('"type":"file"');
    expect(prompts[1]).toContain("Omitted image chart.png (image/png)");
    expect(result.session.history).toContainEqual(
      expect.objectContaining({ kind: "context.compaction", role: "user" }),
    );
  });

  it("reads a stored session that still carries lastStage as one with no recent rewrite", async () => {
    const recompacting: boolean[] = [];
    const strategy: HarnessCompactionStrategy = (ctx) => {
      if (!ctx.requested) return undefined;
      recompacting.push(ctx.tuning?.recompacting === true);
      return [...checkpointOf("Summary."), ...ctx.history.slice(-1)];
    };

    const result = await compactWith(
      mockModel(async () => summaryStream()),
      async () => {},
      strategy,
      { lastStage: "tail" } as HarnessSession["compaction"],
    );

    expect(recompacting).toEqual([false]);
    expect(result.session.compaction).toMatchObject({ recentRewrite: true });
  });

  it.each([
    ["1.3", 1.3, true],
    ["unset, which uses 1.6", undefined, false],
  ])(
    "judges the kept tail against the target at the session's estimate ratio (%s)",
    async (_name, estimateRatio, keepsToolExchange) => {
      const turnPrompts: Prompt[] = [];
      const model = mockModel(async ({ prompt }) => {
        if (isCompactionSystem(prompt)) return summaryStream();
        turnPrompts.push(prompt);
        return answer();
      });
      const grep = (callId: string): HarnessModelMessage[] => [
        {
          content: [
            { input: { pattern: "todo" }, toolCallId: callId, toolName: "grep", type: "tool-call" },
          ],
          role: "assistant",
        },
        {
          content: [
            {
              output: { type: "json", value: { content: "x".repeat(1_800) } },
              toolCallId: callId,
              toolName: "grep",
              type: "tool-result",
            },
          ],
          role: "tool",
        },
      ];
      const tail: HarnessModelMessage[] = [
        { content: "question", kind: "user", role: "user" },
        ...grep("call-1"),
        ...grep("call-2"),
      ];
      const current: HarnessModelMessage = { content: "go on", kind: "user", role: "user" };
      const verbatimTokens = estimateTokens([
        ...checkpointOf("Alice asked for the quarterly report."),
        ...tail,
        current,
      ] as HarnessModelMessage[]);

      await contextStorage.run(new ContextContainer(), () =>
        untilTurnEnds(
          createBareStepRunner({
            agent: {
              compactionStrategy: createCompactionHarness(),
              model: {
                contextWindowTokens: Math.ceil(verbatimTokens * 1.45) * 2,
                id: "step-model",
              },
            },
            handleEvent: foldingHandler(),
            resolveModel: async () => model,
            tools: new Map(),
          }),
          sessionOf(
            "ratio-session",
            [
              { content: "old notes ".repeat(3_000), kind: "user", role: "user" },
              { content: "ok", role: "assistant" },
              ...tail,
            ],
            { compaction: estimateRatio === undefined ? {} : { estimateRatio } },
          ),
          "go on",
        ),
      );

      expect(turnPrompts.at(0)?.some((message) => message.role === "tool")).toBe(keepsToolExchange);
    },
  );

  it("marks every rewrite as recent and tells the next strategy call it is recompacting", async () => {
    const model = mockModel(async () => summaryStream());
    const recompacting: boolean[] = [];
    const strategy: HarnessCompactionStrategy = (ctx) => {
      if (!ctx.requested) return undefined;
      recompacting.push(ctx.tuning?.recompacting === true);
      return [...checkpointOf("Summary."), ...ctx.history.slice(-1)];
    };

    const first = await compactWith(model, async () => {}, strategy);
    const second = await compactWith(model, async () => {}, strategy, first.session.compaction);

    expect(recompacting).toEqual([false, true]);
    expect(first.session.compaction).toMatchObject({ recentRewrite: true });
    expect(second.session.compaction).toMatchObject({ recentRewrite: true });
  });

  it("fails the change and keeps the history when the result drops a call's result", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { events, handle, issues } = checkedEvents();

    const result = await compactWith(
      mockModel(async () => summaryStream()),
      handle,
      () => [
        {
          content: [{ callId: "lookup-1", input: {}, toolName: "lookup", type: "tool-call" }],
          role: "assistant",
        },
      ],
    );

    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      {
        data: {
          error: { message: expect.stringContaining("but not its result") },
          outcome: "failed",
        },
      },
    ]);
    expect(result.session.history).toHaveLength(3);
    expect(issues).toEqual([]);
  });

  it("fails the change when the strategy rewrites what it returned once asked again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { events, handle, issues } = checkedEvents();

    const result = await compactWith(
      mockModel(async () => summaryStream()),
      handle,
      (ctx) => [
        { content: "Alice asked for the report.", kind: "context.compaction", role: "user" },
        ...ctx.history,
      ],
    );

    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      {
        data: {
          error: { message: expect.stringContaining("changes what it returned when asked again") },
          outcome: "failed",
        },
      },
    ]);
    expect(result.session.history).toHaveLength(3);
    expect(issues).toEqual([]);
  });

  describe("with the measured estimate ratio", () => {
    const kept = (ctx: Pick<HarnessCompactContext, "history">) => [
      ...checkpointOf("S ".repeat(3_000)),
      ...ctx.history.slice(-1),
    ];
    const compactAt = (
      estimateRatio: number,
      contextWindowTokens: number | undefined,
      strategy: HarnessCompactionStrategy,
    ) =>
      contextStorage.run(new ContextContainer(), async () => {
        const events: SessionEvent[] = [];
        const stepped = await createBareStepRunner({
          agent: {
            compactionStrategy: strategy,
            model: {
              ...(contextWindowTokens !== undefined && { contextWindowTokens }),
              id: "summary-model",
            },
          },
          compactOnly: true,
          handleEvent: foldingHandler(async (event) => void events.push(event)),
          resolveModel: async () => mockModel(async () => summaryStream()),
          tools: new Map(),
        })(sessionOf("ratio-session", COMPACT_HISTORY, { compaction: { estimateRatio } }), {});
        return { events, session: stepped.session };
      });
    const outcomes = (events: readonly SessionEvent[]) =>
      filterEventsByType(events, "context.settled").map((event) => event.data);

    it("holds the result to the window in the provider's units", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const size = estimateTokens(
        kept({ history: [COMPACT_HISTORY[2]! as EveModelMessage] }) as HarnessModelMessage[],
      );

      const over = await compactAt(2, Math.ceil(size * 1.5), kept);
      const under = await compactAt(1.25, Math.ceil(size * 1.3), kept);

      expect(outcomes(over.events)).toMatchObject([
        { error: { message: expect.stringContaining("the limit is") }, outcome: "failed" },
      ]);
      expect(outcomes(under.events)).toMatchObject([{ outcome: "completed" }]);
    });

    it("scales the tokens it asks the strategy again with", async () => {
      const asked: number[] = [];
      const strategy: HarnessCompactionStrategy = (ctx) => {
        asked.push(ctx.tokens);
        return ctx.requested ? kept(ctx) : undefined;
      };

      await compactAt(1, undefined, strategy);
      await compactAt(5, undefined, strategy);

      expect(asked).toHaveLength(4);
      expect(asked[3]! / asked[1]!).toBeCloseTo(1.6);
    });
  });

  it("gives below() the history eve passed, whatever the strategy did to its copy", async () => {
    const summarized: string[][] = [];
    const model = mockModel(async ({ prompt }) => {
      summarized.push(userTexts(prompt));
      return summaryStream();
    });

    await compactWith(
      model,
      async () => {},
      async (ctx, below) => {
        (ctx.history as EveModelMessage[]).length = 0;
        return await below();
      },
    );

    expect(summarized.flat().join("\n")).toContain("Please prepare the quarterly report.");
  });

  it("fails the change and the turn when an automatic result doesn't fit the window", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const model = mockModel(async ({ prompt }) =>
      prompt.some((message) => message.role === "tool")
        ? answer()
        : lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`),
    );
    const asked: Pick<HarnessCompactContext, "overflow" | "requested">[] = [];
    const events: SessionEvent[] = [];

    await contextStorage.run(new ContextContainer(), () =>
      untilTurnEnds(
        createBareStepRunner({
          agent: {
            compactionStrategy: (ctx) => {
              asked.push({ overflow: ctx.overflow, requested: ctx.requested });
              return ctx.tokens <= 2_000 ? undefined : ctx.history.slice(1);
            },
            instructions: "You help Alice.",
            model: { contextWindowTokens: 2_500, id: "step-model" },
          },
          handleEvent: foldingHandler(async (event) => void events.push(event)),
          resolveModel: async () => model,
          tools: new Map([["lookup", lookupTool]]),
        }),
        sessionOf("authored-overflow-session"),
        "Which sources back the second claim?",
      ),
    );

    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { error: { message: expect.stringContaining("the limit is") }, outcome: "failed" } },
    ]);
    expect(asked.every((call) => !call.overflow && !call.requested)).toBe(true);
    expect(events.at(-1)).toMatchObject({ data: { outcome: "failed" }, type: "turn.settled" });
    expect(filterEventsByType(events, "session.ended")).toHaveLength(0);
  });

  async function runTurn(
    strategy: HarnessCompactionStrategy,
    respond: (prompt: Prompt) => EdgeStreamResult,
    modelReference: RuntimeModelReference = { contextWindowTokens: 4_000, id: "step-model" },
    system = "You help Alice.",
  ) {
    const requests: LanguageModelV4CallOptions[] = [];
    const model = mockModel(async (options) => {
      requests.push(options);
      return respond(options.prompt);
    });
    const { events, handle, issues } = checkedEvents({ started: false });
    const stepped = await contextStorage.run(new ContextContainer(), () => {
      const fold = foldingHandler();
      return untilTurnEnds(
        createBareStepRunner({
          agent: { compactionStrategy: strategy, instructions: system, model: modelReference },
          handleEvent: async (publication, messages) => {
            await handle(eventsOf(publication));
            await fold(publication, messages);
          },
          resolveModel: async () => model,
          tools: new Map([["lookup", lookupTool]]),
        }),
        sessionOf("authored-trigger-session"),
        "Which sources back the second claim?",
      );
    });
    return { events, issues, requests, session: stepped.session };
  }

  const SUMMARY_PROMPT = "Write a handoff summary for the next model.";
  const isSummaryRequest = (prompt: Prompt) => userTexts(prompt).at(-1) === SUMMARY_PROMPT;
  const turnWithLookup = (prompt: Prompt) =>
    isSummaryRequest(prompt)
      ? summaryStream()
      : userTexts(prompt).length === 1 && !prompt.some((m) => m.role === "tool")
        ? lookup("Let me check.")
        : answer();

  it("asks the strategy before every model call, with neither requested nor overflow set", async () => {
    const asked: Pick<HarnessCompactContext, "overflow" | "requested">[] = [];
    const { requests } = await runTurn((ctx) => {
      asked.push({ overflow: ctx.overflow, requested: ctx.requested });
      return undefined;
    }, turnWithLookup);

    expect(requests).toHaveLength(2);
    expect(asked).toEqual([
      { overflow: false, requested: false },
      { overflow: false, requested: false },
    ]);
  });

  it("leaves the history alone after the turn's answer, whatever the strategy would do", async () => {
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (ctx.history.some((m) => m.role === "user" && m.kind === "context.compaction")) return;
      const summary = await summarizeWith(ctx, ctx.history, { prompt: SUMMARY_PROMPT });
      return [
        ...checkpointOf(summary),
        ...ctx.history.filter((m) => m.role === "user" && m.kind === "user"),
      ];
    };

    const { events, issues, requests, session } = await runTurn(strategy, turnWithLookup);

    const types = events.map((event) => event.type);
    expect(types.filter((type) => type === "context.settled")).toHaveLength(1);
    expect(
      types.slice(types.lastIndexOf("model.started")).some((t) => t.startsWith("context.")),
    ).toBe(false);
    expect(types.indexOf("turn.settled")).toBeGreaterThan(types.lastIndexOf("model.started"));
    expect(requests.filter((request) => isSummaryRequest(request.prompt))).toHaveLength(1);
    expect(session.history.at(-1)).toMatchObject({ role: "assistant" });
    expect(session.history.slice(0, 1)).toEqual([
      checkpointOf("Alice asked for the quarterly report.")[0],
    ]);
    expect(issues).toEqual([]);
  });

  it("tells the strategy the model's context window and max output when the model metadata has them", async () => {
    const seen: HarnessCompactContext["model"][] = [];
    await runTurn(
      (ctx) => {
        seen.push(ctx.model);
        return undefined;
      },
      () => answer(),
      { contextWindowTokens: 4_000, id: "step-model", maxOutputTokens: 64_000 },
    );

    expect(seen).toEqual([
      expect.objectContaining({ contextWindowTokens: 4_000, maxOutputTokens: 64_000 }),
    ]);
  });

  it("sends a custom-prompt summary with the turn's instructions and no tools", async () => {
    let compacted = false;
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (compacted) return undefined;
      compacted = true;
      const summary = await summarizeWith(ctx, ctx.history, { prompt: SUMMARY_PROMPT });
      return [...checkpointOf(summary), ...ctx.history];
    };

    const { requests, session } = await runTurn(strategy, (prompt) =>
      isSummaryRequest(prompt) ? summaryStream() : answer(),
    );

    const [summaryRequest, turnRequest] = requests;
    expect(isSummaryRequest(summaryRequest!.prompt)).toBe(true);
    expect(summaryRequest!.prompt[0]).toEqual(turnRequest!.prompt[0]);
    expect(summaryRequest!.tools).toBeUndefined();
    expect(session.history[0]).toMatchObject({ kind: "context.compaction" });
  });

  it("sends a strategy's own system in place of the agent's instructions", async () => {
    let compacted = false;
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (compacted) return undefined;
      compacted = true;
      const summary = await summarizeWith(ctx, ctx.history, { prompt: SUMMARY_PROMPT, system: "" });
      return [...checkpointOf(summary), ...ctx.history];
    };

    const { requests } = await runTurn(strategy, (prompt) =>
      isSummaryRequest(prompt) ? summaryStream() : answer(),
    );

    const [summaryRequest, turnRequest] = requests;
    expect(turnRequest!.prompt[0]).toMatchObject({ role: "system" });
    expect(summaryRequest!.prompt.some((message) => message.role === "system")).toBe(false);
    expect(summaryRequest!.tools ?? []).toEqual([]);
  });

  it.each([
    ["under", 100, 0],
    ["over", 400, 2_000],
  ])(
    "runs when the request's fixed part is %s 2,000 tokens and fits the window",
    async (_, repeat, atLeast) => {
      let compacted = false;
      const seenFixedTokens: number[] = [];
      const strategy: HarnessCompactionStrategy = async (ctx) => {
        if (compacted) return undefined;
        compacted = true;
        seenFixedTokens.push(ctx.fixedTokens);
        const summary = await summarizeWith(ctx, ctx.history, {
          prompt: SUMMARY_PROMPT,
          system: "",
        });
        return [...checkpointOf(summary), ...ctx.history];
      };

      const { events, session } = await runTurn(
        strategy,
        (prompt) => (isSummaryRequest(prompt) ? summaryStream() : answer()),
        { contextWindowTokens: 10_000, id: "step-model" },
        `You help Alice. ${"Protected instructions. ".repeat(repeat)}`,
      );

      expect(compacted).toBe(true);
      expect(seenFixedTokens[0]).toBeGreaterThan(atLeast);
      expect(filterEventsByType(events, "context.settled")).toMatchObject([
        { data: { kind: "compaction", outcome: "completed" } },
      ]);
      expect(session.history[0]).toMatchObject({ kind: "context.compaction" });
    },
  );

  it("keeps a summary a strategy places after the messages it keeps", async () => {
    let compacted = false;
    const strategy: HarnessCompactionStrategy = (ctx) => {
      if (compacted) return undefined;
      compacted = true;
      return [
        ...ctx.history.filter((message) => message.role === "user" && message.kind === "user"),
        { content: "SUMMARY_LAST", kind: "context.compaction", role: "user" },
      ];
    };

    const { issues, session } = await runTurn(strategy, () => answer());

    const kinds = session.history.map((message) =>
      message.role === "user" ? (message as { kind?: string }).kind : message.role,
    );
    expect(kinds).toEqual(["user", "context.compaction", "assistant"]);
    expect(session.history[1]).toMatchObject({ content: "SUMMARY_LAST" });
    expect(issues).toEqual([]);
  });
});

describe("a request over the model's context window", () => {
  const overflow = () =>
    apiError("prompt is too long: 208310 tokens > 200000 maximum", {
      responseBody: JSON.stringify({
        error: {
          message: "prompt is too long: 208310 tokens > 200000 maximum",
          type: "invalid_request_error",
        },
        type: "error",
      }),
    });
  const history: HarnessModelMessage[] = [
    ...COMPACT_HISTORY,
    { content: "The report is half done.", role: "assistant" },
  ];

  async function runOverflowTurn(input: {
    readonly turnCall: () => Promise<EdgeStreamResult>;
    readonly summaryCall?: () => Promise<EdgeStreamResult>;
    readonly compactionStrategy?: Harness | HarnessCompactionStrategy;
  }) {
    const model = mockModel(async ({ prompt }) => {
      const system = prompt[0]?.role === "system" ? prompt[0].content : "";
      return system.includes("You help Alice.")
        ? await input.turnCall()
        : await (input.summaryCall ?? summaryStream)();
    });
    const events: SessionEvent[] = [];
    const result = await contextStorage.run(new ContextContainer(), () =>
      untilTurnEnds(
        createBareStepRunner({
          agent: {
            compactionStrategy: input.compactionStrategy ?? createCompactionHarness(),
            instructions: "You help Alice.",
            model: { contextWindowTokens: 200_000, id: "step-model" },
          },
          handleEvent: foldingHandler(async (event) => void events.push(event)),
          resolveModel: async () => model,
          tools: new Map(),
        }),
        sessionOf("overflow", history),
        "Is it done yet?",
      ),
    );
    return { events, result };
  }

  it("compacts on the retry after a provider rejection and retries the step once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnCall = vi
      .fn<() => Promise<EdgeStreamResult>>()
      .mockRejectedValueOnce(overflow())
      .mockImplementation(async () => answer());
    const summaryCall = vi.fn(async () => summaryStream());

    const { events, result } = await runOverflowTurn({ summaryCall, turnCall });

    expect(turnCall).toHaveBeenCalledTimes(2);
    expect(summaryCall).toHaveBeenCalledTimes(1);
    expect(filterEventsByType(events, "context.settled")).toMatchObject([
      { data: { kind: "compaction", outcome: "completed" } },
    ]);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
    expect(result.session.history).toContainEqual(
      checkpointOf("Alice asked for the quarterly report.")[0],
    );
  });

  it("asks the strategy again with overflow set on the retry after a provider rejection", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const asked: Pick<HarnessCompactContext, "overflow" | "requested">[] = [];
    const strategy: HarnessCompactionStrategy = (ctx) => {
      asked.push({ overflow: ctx.overflow, requested: ctx.requested });
      return ctx.overflow ? ctx.history.slice(-1) : undefined;
    };
    const turnCall = vi
      .fn<() => Promise<EdgeStreamResult>>()
      .mockRejectedValueOnce(overflow())
      .mockImplementation(async () => answer());

    const { events } = await runOverflowTurn({ compactionStrategy: strategy, turnCall });

    expect(asked[0]).toEqual({ overflow: false, requested: false });
    expect(asked.filter((ctx) => ctx.overflow)).toEqual([{ overflow: true, requested: false }]);
    expect(turnCall).toHaveBeenCalledTimes(2);
    expect(
      events
        .map((event) => event.type)
        .filter((type) => ["context.started", "model.requested", "model.retried"].includes(type)),
    ).toEqual(["model.requested", "model.retried", "context.started"]);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
  });

  it("fails the compaction without sending the request again when the strategy keeps the history on an overflow", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnCall = vi.fn(async (): Promise<EdgeStreamResult> => {
      throw overflow();
    });

    const { events } = await runOverflowTurn({ compactionStrategy: () => undefined, turnCall });

    expect(turnCall).toHaveBeenCalledOnce();
    expect(JSON.stringify(events)).toContain('"code":"COMPACTION_FAILED"');
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "failed" },
    });
  });

  it("fails the turn when the retried call overflows again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const turnCall = vi.fn(async (): Promise<EdgeStreamResult> => {
      throw overflow();
    });

    const { events } = await runOverflowTurn({ turnCall });

    expect(turnCall).toHaveBeenCalledTimes(2);
    expect(filterEventsByType(events, "context.settled")).toHaveLength(1);
    expect(JSON.stringify(events)).toContain('"code":"MODEL_CALL_FAILED"');
    expect(JSON.stringify(events)).toContain("The request exceeds the model's context window.");
  });

  it("fails the turn as a compaction failure when a strategy lets CompactionOverflowError escape", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.overflow) return undefined;
      await summarizeWith(ctx, ctx.history.slice(0, -1), { system: SUMMARIZER_SYSTEM });
      return undefined;
    };
    const rejectOverflow = vi.fn(async (): Promise<EdgeStreamResult> => {
      throw overflow();
    });

    const { events } = await runOverflowTurn({
      compactionStrategy: strategy,
      summaryCall: rejectOverflow,
      turnCall: vi.fn(async (): Promise<EdgeStreamResult> => {
        throw overflow();
      }),
    });

    const settled = JSON.stringify(filterEventsByType(events, "turn.settled")[0]);
    expect(settled).toContain('"code":"COMPACTION_FAILED"');
    expect(settled).not.toContain('"code":"MODEL_CALL_FAILED"');
  });

  it("rejects ctx.call() with CompactionOverflowError, so a strategy can shrink and retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const errors: unknown[] = [];
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.overflow) return undefined;
      let older = ctx.history.slice(0, -1);
      for (;;) {
        try {
          return [
            ...checkpointOf(await summarizeWith(ctx, older, { system: SUMMARIZER_SYSTEM })),
            ...ctx.history.slice(-1),
          ];
        } catch (error) {
          errors.push(error);
          if (!(error instanceof CompactionOverflowError)) throw error;
          older = older.slice(1);
        }
      }
    };
    const summaryCall = vi
      .fn<() => Promise<EdgeStreamResult>>()
      .mockRejectedValueOnce(overflow())
      .mockImplementation(async () => summaryStream());
    const turnCall = vi
      .fn<() => Promise<EdgeStreamResult>>()
      .mockRejectedValueOnce(overflow())
      .mockImplementation(async () => answer());

    const { events } = await runOverflowTurn({
      compactionStrategy: strategy,
      summaryCall,
      turnCall,
    });

    expect(errors).toEqual([expect.any(CompactionOverflowError)]);
    expect(summaryCall).toHaveBeenCalledTimes(2);
    expect(filterEventsByType(events, "turn.settled")[0]).toMatchObject({
      data: { outcome: "completed" },
    });
  });
});

describe("a compaction strategy and the built-in compaction below it", () => {
  const summarized = checkpointOf("Alice asked for the quarterly report.")[0]!;

  const compactOn = (
    compactionStrategy: Harness | HarnessCompactionStrategy | undefined,
    options: {
      readonly abortSignal?: AbortSignal;
      readonly model?: MockLanguageModelV4;
      readonly events?: SessionEvent[];
    } = {},
  ) => {
    const model = options.model ?? mockModel(async () => summaryStream());
    return contextStorage.run(new ContextContainer(), () =>
      createBareStepRunner({
        abortSignal: options.abortSignal,
        agent: { compactionStrategy, model: { id: "summary-model" } },
        compactOnly: true,
        handleEvent: foldingHandler(async (event) => void options.events?.push(event)),
        resolveModel: async () => model,
        tools: new Map(),
      })(sessionOf("below", COMPACT_HISTORY), {}),
    );
  };

  it("compacts like an agent with no strategy when the strategy returns what below() returns", async () => {
    const plainModel = mockModel(async () => summaryStream());
    const strategyModel = mockModel(async () => summaryStream());

    const plain = await compactOn(undefined, { model: plainModel });
    const delegated = await compactOn(async (_ctx, below) => await below(), {
      model: strategyModel,
    });

    expect(plain.session.history).toContainEqual(summarized);
    expect(delegated.session.history).toEqual(plain.session.history);
    expect(strategyModel.doStreamCalls).toHaveLength(plainModel.doStreamCalls.length);
  });

  it("sends both ctx.call() and below() to compaction.model when set, while honoring explicit request.model", async () => {
    const turnModel = mockModel(async () => summaryStream(), { modelId: "turn-model" });
    const compactionModel = mockModel(async () => summaryStream(), { modelId: "compaction-model" });
    const explicitModel = mockModel(async () => summaryStream(), { modelId: "explicit-model" });
    const identities: string[] = [];
    const strategy: HarnessCompactionStrategy = async (ctx, below) => {
      if (identities.length > 0) return undefined;
      identities.push(ctx.model.id);
      await ctx.call({ messages: ctx.history });
      await ctx.call({ messages: ctx.history, model: "explicit-model" });
      return await below();
    };

    await contextStorage.run(new ContextContainer(), () =>
      createBareStepRunner({
        agent: {
          compactionModel: { id: "compaction-model" },
          compactionStrategy: strategy,
          model: { id: "turn-model" },
        },
        compactOnly: true,
        handleEvent: foldingHandler(async () => {}),
        resolveModel: async (reference) =>
          reference.id === "compaction-model"
            ? compactionModel
            : reference.id === "explicit-model"
              ? explicitModel
              : turnModel,
        tools: new Map(),
      })(sessionOf("below", COMPACT_HISTORY), {}),
    );

    expect(identities).toEqual(["compaction-model"]);
    expect(turnModel.doStreamCalls).toHaveLength(0);
    expect(compactionModel.doStreamCalls).toHaveLength(2);
    expect(explicitModel.doStreamCalls).toHaveLength(1);
  });

  it("honors defineHarness({ model }) overrides when resolving between-turn compaction identity", async () => {
    const turnModel = new MockLanguageModelV4({
      doStream: async () => summaryStream(),
      modelId: "gpt-5.4",
      provider: "openai.responses",
    });
    const compactionModel = new MockLanguageModelV4({
      doStream: async () => summaryStream(),
      modelId: "compaction-model",
    });
    const seen: { readonly modelId: string; readonly hasNative: boolean }[] = [];
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      seen.push({
        hasNative: ctx.native !== undefined,
        modelId: ctx.model.id,
      });
      return undefined;
    };

    await contextStorage.run(new ContextContainer(), () =>
      createBareStepRunner({
        agent: {
          compactionModel: { id: "compaction-model", sourceField: "compaction.model" },
          compactionStrategy: strategy,
          model: { id: "openai/gpt-5.4" },
        },
        compactOnly: true,
        handleEvent: foldingHandler(async () => {}),
        harness: [
          defineHarness({
            model: (modelCtx, below) =>
              modelCtx.purpose === "compaction" ? modelCtx.turnModel!.id : below(),
          }),
        ],
        resolveModel: async (reference) =>
          reference.id === "compaction-model" ? compactionModel : turnModel,
        tools: new Map(),
      })(sessionOf("override", COMPACT_HISTORY), {}),
    );

    expect(seen).toEqual([{ hasNative: false, modelId: "openai/gpt-5.4" }]);
  });

  it("runs the built-in summary once however many times the strategy calls below()", async () => {
    const model = mockModel(async () => summaryStream());
    let sameRef = false;
    const result = await compactOn(
      async (_ctx, below) => {
        const first = await below();
        const second = await below();
        sameRef = second === first;
        return second;
      },
      { model },
    );

    expect(sameRef).toBe(true);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(result.session.history).toContainEqual(summarized);
  });

  it("runs no summary when the strategy never calls below()", async () => {
    const model = mockModel(async () => summaryStream());
    const result = await compactOn(
      (ctx) => [{ content: "Kept by the strategy.", role: "assistant" }, ...ctx.history.slice(-1)],
      { model },
    );

    expect(model.doStreamCalls).toHaveLength(0);
    expect(result.session.history).toContainEqual({
      content: "Kept by the strategy.",
      role: "assistant",
    });
  });

  it("fails the change and keeps the history when the strategy throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const model = mockModel(async () => summaryStream());
    const events: SessionEvent[] = [];

    const result = await compactOn(
      () => {
        throw new Error("The strategy's provider is down.");
      },
      { events, model },
    );

    expect(model.doStreamCalls).toHaveLength(0);
    expect(filterEventsByType(events, "delivery.settled")).toMatchObject([
      { data: { outcome: "failed", reason: "compaction-failed" } },
    ]);
    expect(result.session.history).toEqual(COMPACT_HISTORY);
  });

  it("keeps the history when the turn is cancelled during the strategy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = new AbortController();
    const events: SessionEvent[] = [];

    const result = await compactOn(
      () => {
        controller.abort();
        throw new Error("aborted");
      },
      { abortSignal: controller.signal, events },
    );

    expect(result.session.history).toEqual(COMPACT_HISTORY);
    expect(filterEventsByType(events, "delivery.settled")).not.toMatchObject([
      { data: { outcome: "applied" } },
    ]);
  });

  it("keeps the history when a strategy hides a dead session stream behind another error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const events: SessionEvent[] = [];
    const model = mockModel(async () => {
      throw new SessionStreamWriteError(new Error("HTTP 503"));
    });

    const result = await compactOn(
      async (ctx) => {
        try {
          return (await ctx.call({ messages: ctx.history })).messages;
        } catch {
          throw new Error("the summary failed");
        }
      },
      { events, model },
    );

    expect(events.map((event) => event.type)).not.toContain("context.settled");
    expect(result.session.history).toEqual(COMPACT_HISTORY);
  });
});

describe("mid-turn compaction with dynamic definitions", () => {
  type DynamicDefinitionSpec = NonNullable<
    Parameters<typeof dynamicModelStack>[0]["definitions"]
  >[number];

  async function runDynamicCompactionTurn(input: {
    readonly abortSignal?: AbortSignal;
    readonly contextWindowTokens?: number;
    readonly definitions: readonly DynamicDefinitionSpec[];
    readonly history?: readonly HarnessModelMessage[];
    readonly message: string;
    readonly modelEvaluations?: () => {
      readonly model: string;
      readonly modelContextWindowTokens: number;
    };
    readonly onCompactionSettled?: (count: number) => void;
    readonly onModelCall: (call: {
      readonly prompt: Prompt;
      readonly system: string;
      readonly tools: readonly string[];
      readonly users: readonly string[];
    }) => Promise<EdgeStreamResult> | EdgeStreamResult;
    readonly sessionId: string;
    readonly thresholdPercent?: number;
    readonly tools?: HarnessToolMap;
  }) {
    let compactions = 0;
    const events: SessionEvent[] = [];
    const model = mockModel(async ({ prompt, tools }) => {
      if (isCompactionSystem(prompt)) return summaryStream();
      const system = prompt[0]?.role === "system" ? prompt[0].content : "";
      return await input.onModelCall({
        prompt,
        system,
        tools: (tools ?? []).map((tool) => tool.name),
        users: userTexts(prompt),
      });
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, input.sessionId);
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: input.sessionId,
      turn: { id: "turn_0", sequence: 0 },
    });
    const harness = await dynamicModelStack({
      definitions: input.definitions,
      model: defineDynamicModel(
        input.modelEvaluations ??
          (() => ({
            model: "openai/step-model",
            modelContextWindowTokens: input.contextWindowTokens ?? 2_000,
          })),
      ),
    });
    const result = await contextStorage.run(ctx, () =>
      untilTurnEnds(
        createBareStepRunner({
          abortSignal: input.abortSignal,
          defaultSettings: { thresholdPercent: input.thresholdPercent },
          handleEvent: foldingHandler(async (event) => {
            events.push(event);
            if (
              event.type === "context.settled" &&
              event.data.kind === "compaction" &&
              event.data.outcome === "completed"
            ) {
              compactions += 1;
              input.onCompactionSettled?.(compactions);
            }
          }),
          harness,
          resolveModel: async () => model,
          tools: input.tools ?? new Map(),
        }),
        sessionOf(input.sessionId, input.history ?? []),
        input.message,
      ),
    );
    return { compactions, events, result };
  }

  it("re-evaluates dynamic instructions and tools before rebuilding the request after proactive compaction without re-selecting the model", async () => {
    const question = "Which sources back the second claim?";
    let compactions = 0;
    const seenAfterCompaction: string[] = [];
    const postCompactToolExecute = vi.fn(async () => "post-compact-result");
    const modelEvaluations = vi.fn(() => ({
      model: "openai/step-model",
      modelContextWindowTokens: 2_000,
    }));
    const requests: {
      readonly prompt: Prompt;
      readonly system: string;
      readonly tools: readonly string[];
      readonly users: readonly string[];
    }[] = [];

    const run = await runDynamicCompactionTurn({
      definitions: [
        {
          evaluate: async (evalCtx) => {
            if (compactions === 0) return null;
            seenAfterCompaction.push(JSON.stringify(await evalCtx.messages()));
            return defineInstructions({
              content: `Compaction ${compactions} user note.`,
              role: "user",
            });
          },
          kind: "instructions",
          slug: "compaction-note",
        },
        {
          evaluate: () =>
            defineInstructions({
              content: compactions === 0 ? "Initial user policy." : "Updated user policy.",
              role: "user",
            }),
          kind: "instructions",
          slug: "user-policy",
        },
        {
          evaluate: () =>
            defineInstructions({
              content: compactions === 0 ? "Initial system policy." : "Updated system policy.",
              role: "system",
            }),
          kind: "instructions",
          slug: "system-policy",
        },
        {
          evaluate: () =>
            compactions === 0
              ? null
              : {
                  post_compact_tool: defineTool({
                    description: "Available after compaction.",
                    execute: postCompactToolExecute,
                    inputSchema: {},
                  }),
                },
          kind: "tool",
          slug: "post-compact",
        },
      ],
      message: question,
      modelEvaluations,
      onCompactionSettled: (count) => {
        compactions = count;
      },
      onModelCall: (call) => {
        requests.push(call);
        if (requests.length === 1) return lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`);
        if (requests.length === 2) {
          return streamChunks([
            { type: "stream-start", warnings: [] },
            { input: "{}", toolCallId: "post-1", toolName: "post_compact_tool", type: "tool-call" },
            finish("tool-calls"),
          ]);
        }
        return answer();
      },
      sessionId: "mid-turn-dynamic-proactive",
      thresholdPercent: 1,
      tools: new Map([["lookup", lookupTool]]),
    });

    expect(run.compactions).toBe(1);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.users).toEqual(["Initial user policy.", question]);
    expect(requests[0]!.system).toContain("Initial system policy.");
    expect(requests[0]!.tools).not.toContain("post_compact_tool");
    expect(requests[1]!.users).toEqual([
      expect.stringMatching(/^Summary of our conversation so far:/),
      "Compaction 1 user note.",
      "Updated user policy.",
      question,
    ]);
    expect(requests[1]!.system).toContain("Updated system policy.");
    expect(requests[1]!.system).not.toContain("Initial system policy.");
    expect(requests[1]!.tools).toContain("post_compact_tool");
    expect(postCompactToolExecute).toHaveBeenCalledOnce();
    expect(JSON.stringify(requests[2]!.prompt)).toContain("post-compact-result");
    expect(seenAfterCompaction[0]).toContain("Alice asked for the quarterly report.");
    expect(modelEvaluations).toHaveBeenCalledTimes(3);
  });

  it("re-evaluates dynamic instructions after reactive overflow compaction before retrying the call", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let compactions = 0;
    let overflowed = false;
    const requests: { readonly system: string; readonly users: readonly string[] }[] = [];

    const run = await runDynamicCompactionTurn({
      contextWindowTokens: 200_000,
      definitions: [
        {
          evaluate: () =>
            compactions === 0
              ? null
              : defineInstructions({ content: "Overflow recovery user note.", role: "user" }),
          kind: "instructions",
          slug: "overflow-note",
        },
        {
          evaluate: () =>
            defineInstructions({
              content: compactions === 0 ? "Before overflow system." : "After overflow system.",
              role: "system",
            }),
          kind: "instructions",
          slug: "overflow-system",
        },
      ],
      history: [
        { content: "Earlier request.", kind: "user", role: "user" },
        { content: "Earlier response.", role: "assistant" },
      ],
      message: "Continue from there.",
      onCompactionSettled: (count) => {
        compactions = count;
      },
      onModelCall: ({ system, users }) => {
        if (!overflowed) {
          overflowed = true;
          throw apiError("prompt is too long: exceeds the context window");
        }
        requests.push({ system, users });
        return answer();
      },
      sessionId: "mid-turn-dynamic-overflow",
    });

    expect(run.compactions).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.users).toContain("Overflow recovery user note.");
    expect(requests[0]!.system).toContain("After overflow system.");
    expect(requests[0]!.system).not.toContain("Before overflow system.");
  });

  it("fails the turn with REACTION_FAILED without retrying when post-compaction re-evaluation throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let compactions = 0;
    let turnCalls = 0;
    const evaluate = vi.fn(() => {
      if (compactions > 0) {
        throw apiError("Post-compaction instruction store unavailable.", {
          isRetryable: true,
          statusCode: 503,
          url: "https://store.example/state",
        });
      }
      return defineInstructions({ content: "Initial policy.", role: "user" });
    });

    const run = await runDynamicCompactionTurn({
      definitions: [{ evaluate, kind: "instructions", slug: "failing" }],
      message: "Which sources back the second claim?",
      onCompactionSettled: (count) => {
        compactions = count;
      },
      onModelCall: () => {
        turnCalls += 1;
        return turnCalls === 1 ? lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`) : answer();
      },
      sessionId: "mid-turn-dynamic-fails",
      thresholdPercent: 1,
      tools: new Map([["lookup", lookupTool]]),
    });

    expect(run.compactions).toBe(1);
    expect(turnCalls).toBe(1);
    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(run.result.outcome.kind).not.toBe("continue");
    expect(filterEventsByType(run.events, "model.settled").at(-1)).toMatchObject({
      data: { error: { code: "REACTION_FAILED" }, outcome: "failed" },
    });
    expect(filterEventsByType(run.events, "turn.settled")[0]).toMatchObject({
      data: { error: { code: "REACTION_FAILED" }, outcome: "failed" },
    });
  });

  it("skips post-compaction re-evaluation when the turn aborts during compaction", async () => {
    const controller = new AbortController();
    let compactions = 0;
    const evaluate = vi.fn(() =>
      defineInstructions({ content: `Policy ${compactions}.`, role: "user" }),
    );

    await expect(
      runDynamicCompactionTurn({
        abortSignal: controller.signal,
        definitions: [{ evaluate, kind: "instructions", slug: "aborted" }],
        message: "Which sources back the second claim?",
        onCompactionSettled: (count) => {
          compactions = count;
          controller.abort();
        },
        onModelCall: () => lookup(`Let me check. ${"lorem ipsum ".repeat(1_500)}`),
        sessionId: "mid-turn-dynamic-aborted",
        thresholdPercent: 1,
        tools: new Map([["lookup", lookupTool]]),
      }),
    ).rejects.toThrow(/aborted|cancel/i);

    expect(compactions).toBe(1);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });
});

describe("compaction start lifecycle events", () => {
  it("emits context.started before compact executes and context.settled after it completes even without ctx.call()", async () => {
    const { events, handle, issues } = checkedEvents();
    let sawStartedInsideCompact = false;
    let sawSettledInsideCompact = false;

    const result = await compactWith(
      mockModel(async () => summaryStream()),
      handle,
      async (ctx) => {
        sawStartedInsideCompact = events.some(
          (event) => event.type === "context.started" && event.data.kind === "compaction",
        );
        sawSettledInsideCompact = events.some((event) => event.type === "context.settled");
        return [...checkpointOf("Custom summary without model call."), ...ctx.history.slice(-1)];
      },
    );

    expect(sawStartedInsideCompact).toBe(true);
    expect(sawSettledInsideCompact).toBe(false);
    expect(
      events.filter(
        (event) => event.type === "context.started" || event.type === "context.settled",
      ),
    ).toMatchObject([
      { data: { kind: "compaction" }, type: "context.started" },
      { data: { kind: "compaction", outcome: "completed" }, type: "context.settled" },
    ]);
    expect(result.session.history[0]).toMatchObject({ kind: "context.compaction" });
    expect(issues).toEqual([]);
  });

  it("emits context.started before compact throws and settles context.settled as failed without ctx.call()", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { events, handle, issues } = checkedEvents();
    let sawStartedBeforeThrow = false;

    const result = await compactWith(
      mockModel(async () => summaryStream()),
      handle,
      async () => {
        sawStartedBeforeThrow = events.some(
          (event) => event.type === "context.started" && event.data.kind === "compaction",
        );
        throw new Error("Custom compactor crashed.");
      },
    );

    expect(sawStartedBeforeThrow).toBe(true);
    expect(
      events.filter(
        (event) => event.type === "context.started" || event.type === "context.settled",
      ),
    ).toMatchObject([
      { data: { kind: "compaction" }, type: "context.started" },
      {
        data: {
          error: { code: "COMPACTION_FAILED", message: "Custom compactor crashed." },
          kind: "compaction",
          outcome: "failed",
        },
        type: "context.settled",
      },
    ]);
    expect(result.session.history).toEqual(COMPACT_HISTORY);
    expect(issues).toEqual([]);
  });

  it("emits context.started before overflow compact executes without ctx.call() and stays silent on normal turns", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { events, handle, issues } = checkedEvents({ started: false });
    const normalCheckStarted: boolean[] = [];
    let startedDuringOverflow = false;
    const turnCall = vi
      .fn<() => Promise<EdgeStreamResult>>()
      .mockRejectedValueOnce(
        apiError("prompt is too long: 208310 tokens > 200000 maximum", {
          responseBody: JSON.stringify({
            error: {
              message: "prompt is too long: 208310 tokens > 200000 maximum",
              type: "invalid_request_error",
            },
            type: "error",
          }),
        }),
      )
      .mockImplementation(async () => answer());

    await createBareStepRunner({
      agent: {
        compactionStrategy: async (ctx) => {
          const started = events.some(
            (event) => event.type === "context.started" && event.data.kind === "compaction",
          );
          if (!ctx.overflow) {
            normalCheckStarted.push(started);
            return undefined;
          }
          startedDuringOverflow = started;
          return [...checkpointOf("Overflow summary."), ...ctx.history.slice(-1)];
        },
        model: { contextWindowTokens: 200_000, id: "step-model" },
      },
      handleEvent: (publication) => handle(eventsOf(publication)),
      resolveModel: async () => mockModel(turnCall),
      tools: new Map(),
    })(sessionOf("overflow-lifecycle", COMPACT_HISTORY), { message: "Continue." });

    expect(normalCheckStarted[0]).toBe(false);
    expect(startedDuringOverflow).toBe(true);
    expect(
      events.filter(
        (event) => event.type === "context.started" || event.type === "context.settled",
      ),
    ).toMatchObject([
      {
        data: { kind: "compaction", trigger: { inputTokens: expect.any(Number) } },
        type: "context.started",
      },
      { data: { kind: "compaction", outcome: "completed" }, type: "context.settled" },
    ]);
    expect(issues).toEqual([]);
  });
});
