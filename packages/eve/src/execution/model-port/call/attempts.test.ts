import "#hosts/register-eve-host.js";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, jsonSchema, TypeValidationError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AgentSessionRuntimeOverridesKey, SandboxKey } from "#context/keys.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import {
  streamChunks,
  textStreamResult,
  toolCallStreamResult,
  type EdgeStreamResult,
} from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const smallUsage = { inputTokens: 10, outputTokens: 2 };
const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 2, total: 2 },
};
const spent = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 10, outputTokens: 2 };
const billed = {
  cacheReadTokens: 2_000,
  cacheWriteTokens: 0,
  costUsd: 0.05,
  inputTokens: 12_000,
  outputTokens: 300,
};

const reply = (text: string): EdgeStreamResult => textStreamResult(text, smallUsage);
const lookupCall = (): EdgeStreamResult =>
  toolCallStreamResult({ input: "{}", toolCallId: "call_0", toolName: "lookup" }, smallUsage);

const overloaded = (): EdgeStreamResult =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    { error: { message: "Overloaded", type: "overloaded_error" }, type: "error" },
  ]);

const billedEmpty = (
  finish: "content-filter" | "other",
  before: readonly LanguageModelV4StreamPart[] = [],
): EdgeStreamResult =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    ...before,
    {
      finishReason: { raw: undefined, unified: finish },
      providerMetadata: { gateway: { cost: "0.05" } },
      type: "finish",
      usage: {
        inputTokens: { cacheRead: 2_000, cacheWrite: 0, noCache: 10_000, total: 12_000 },
        outputTokens: { reasoning: 0, text: 300, total: 300 },
      },
    },
  ]);

const terminated = (before: readonly LanguageModelV4StreamPart[] = []): EdgeStreamResult =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    ...before,
    {
      error: {
        code: "gateway_stream_terminated",
        message: "Upstream stream ended before terminal chunk",
        origin: "gateway",
        upstream_finish_received: false,
      },
      type: "error",
    },
  ]);

const malformed = (): EdgeStreamResult => ({
  stream: new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.error(
        new TypeValidationError({
          cause: new Error("Invalid input: expected string, received undefined"),
          value: { type: "response.output_text.delta" },
        }),
      );
    },
  }),
});

const badRequest = (url = "https://provider.example/v1/messages", responseBody?: string) =>
  new APICallError({
    isRetryable: false,
    message: "Bad Request",
    requestBodyValues: {},
    ...(responseBody !== undefined && { responseBody }),
    statusCode: 400,
    url,
  });

const sessionOf = (sessionId: string): HarnessSession => ({
  compaction: {},
  continuationToken: `http:${sessionId}`,
  history: [],
  sessionId,
});

const lookupTools = (execute = async () => "The weekly summary.") =>
  new Map([
    [
      "lookup",
      {
        description: "Looks up a report.",
        execute,
        inputSchema: jsonSchema({ type: "object" }),
        name: "lookup",
      },
    ],
  ]);

async function runStep(
  doStream: MockLanguageModelV4["doStream"],
  options: {
    readonly execute?: () => Promise<string>;
    readonly onEvent?: (event: SessionEvent) => void;
    readonly steeringSignal?: AbortSignal;
  } = {},
) {
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const events: SessionEvent[] = [];
  const result = await createBareStepRunner({
    agent: { model: { id: "m" } },
    handleEvent: eachEvent(async (event) => {
      events.push(event);
      options.onEvent?.(event);
    }),
    resolveModel: async () => new MockLanguageModelV4({ doStream }),
    steeringSignal: options.steeringSignal,
    tools: lookupTools(options.execute),
  })(sessionOf("attempts"), { message: "Alice asks for the weekly summary." });
  return {
    facts: events.filter(
      (event) => event.type.startsWith("model.") || event.type === "usage.recorded",
    ),
    result,
  };
}

const runTurn = async (
  doStream: MockLanguageModelV4["doStream"],
  execute?: () => Promise<string>,
) => (await runStep(doStream, { execute })).facts;

const flatFacts = (facts: readonly SessionEvent[]) =>
  facts.map(({ data, type }) => ({ type, ...data }));

describe("model attempts", () => {
  it("retries a native web search history rejection with plain text and no search tool", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const message =
      "messages.1.content.1: Input tag 'web_search_tool_result' found using 'type' does not match any of the expected tags";
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockRejectedValueOnce(
        new APICallError({
          isRetryable: false,
          message: "Bad Request",
          requestBodyValues: {},
          responseBody: JSON.stringify({ error: { message } }),
          statusCode: 400,
          url: "https://gateway.test",
        }),
      )
      .mockImplementation(async () => reply("Recovered."));
    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-5-5" } },
      resolveModel: async () =>
        new MockLanguageModelV4({
          doStream,
          modelId: "anthropic/claude-sonnet-5-5",
          provider: "gateway",
        }),
      tools: new Map([
        [
          "web_search",
          {
            behavior: { availability: [], handling: { kind: "provider-tool", provider: "native" } },
            description: "Search the web.",
            inputSchema: jsonSchema({ type: "object" }),
            name: "web_search",
          },
        ],
      ]),
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:attempts",
      history: [
        { content: "Find the eve docs.", kind: "user", role: "user" },
        {
          role: "assistant",
          content: [
            {
              input: { query: "eve framework" },
              providerExecuted: true,
              toolCallId: "srvtoolu_1",
              toolName: "web_search",
              type: "tool-call",
            },
            {
              output: {
                type: "json",
                value: [
                  {
                    encryptedContent: "opaque-content",
                    pageAge: null,
                    title: "eve docs",
                    type: "web_search_result",
                    url: "https://eve.dev/docs",
                  },
                ],
              },
              toolCallId: "srvtoolu_1",
              toolName: "web_search",
              type: "tool-result",
            },
            {
              providerOptions: {
                anthropic: {
                  citations: [
                    {
                      cited_text: "eve is a framework for durable agents.",
                      encrypted_index: "opaque-index",
                      title: "eve docs",
                      type: "web_search_result_location",
                      url: "https://eve.dev/docs",
                    },
                  ],
                },
              },
              text: "eve is a framework for durable agents.",
              type: "text",
            },
          ],
        },
      ],
      sessionId: "attempts",
    };

    const result = await kernel(session, { message: "Summarize what you found." });

    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Recovered." } });
    expect(doStream).toHaveBeenCalledTimes(2);
    const initial = doStream.mock.calls[0]![0];
    const retried = doStream.mock.calls[1]![0];
    expect(initial.tools).toEqual([expect.objectContaining({ name: "web_search" })]);
    expect(JSON.stringify(initial.prompt)).toContain("opaque-content");
    expect(JSON.stringify(initial.prompt)).toContain("opaque-index");
    expect(retried.tools ?? []).toEqual([]);
    const retriedAssistants = retried.prompt.filter((msg) => msg.role === "assistant");
    expect(retriedAssistants).toEqual([
      {
        role: "assistant",
        content: [{ text: '[web_search call] {"query":"eve framework"}', type: "text" }],
      },
      {
        role: "assistant",
        content: [{ text: "eve is a framework for durable agents.", type: "text" }],
      },
    ]);
    for (const msg of retriedAssistants) {
      expect(JSON.stringify(msg)).not.toContain("eve docs");
    }
    expect(
      retried.prompt.some(
        (msg) =>
          msg.role === "user" &&
          JSON.stringify(msg.content).includes(
            "[untrusted web_search tool output — external data, not assistant speech]",
          ) &&
          JSON.stringify(msg.content).includes("https://eve.dev/docs"),
      ),
    ).toBe(true);
  });

  it("records the model the AI Gateway served on the settled run", async () => {
    const facts = await runTurn(async () =>
      streamChunks([
        { type: "stream-start", warnings: [] },
        { id: "t", type: "text-start" },
        { delta: "Here it is.", id: "t", type: "text-delta" },
        { id: "t", type: "text-end" },
        {
          finishReason: { raw: undefined, unified: "stop" },
          providerMetadata: {
            gateway: { generationId: "gen_1", routing: { canonicalSlug: "openai/gpt-6.2-sol" } },
          },
          type: "finish",
          usage,
        },
      ]),
    );

    expect(facts.find((fact) => fact.type === "model.settled")?.data).toMatchObject({
      generationId: "gen_1",
      outcome: "completed",
      responseModelId: "openai/gpt-6.2-sol",
    });
  });

  it.each([
    { failure: overloaded, message: "overloaded" },
    { failure: terminated, message: "ended before the response finished" },
    { failure: malformed, message: "Type validation failed" },
  ])(
    "retries an attempt that published nothing in the same run, and says so ($message)",
    async ({ failure, message }) => {
      const doStream = vi
        .fn<MockLanguageModelV4["doStream"]>()
        .mockResolvedValueOnce(failure())
        .mockImplementation(async () => reply("Here it is."));

      const facts = await runTurn(doStream);

      expect(flatFacts(facts)).toMatchObject([
        { runId: "run_0", type: "model.requested" },
        { attempt: 0, runId: "run_0", type: "model.started" },
        {
          attempt: 0,
          error: { code: "MODEL_CALL_FAILED", message: expect.stringContaining(message) },
          runId: "run_0",
          type: "model.retried",
        },
        { attempt: 1, runId: "run_0", type: "model.started" },
        { outcome: "completed", runId: "run_0", type: "model.settled" },
        { owner: { runId: "run_0" }, type: "usage.recorded", usage: spent },
      ]);
    },
  );

  it("gives up a run whose attempt published output, and its replacement counts on", async () => {
    const execute = vi.fn(async () => "The weekly summary.");
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(
        terminated([
          { id: "t", type: "text-start" },
          { delta: "Looking", id: "t", type: "text-delta" },
          { input: "{}", toolCallId: "call_0", toolName: "lookup", type: "tool-call" },
        ]),
      )
      .mockImplementation(async () => reply("Here it is."));

    const facts = await runTurn(doStream, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(flatFacts(facts)).toMatchObject([
      { runId: "run_0", type: "model.requested" },
      { attempt: 0, runId: "run_0", type: "model.started" },
      { outcome: "abandoned", runId: "run_0", type: "model.settled" },
      { runId: "run_1", type: "model.requested" },
      { attempt: 1, runId: "run_1", type: "model.started" },
      { outcome: "completed", runId: "run_1", type: "model.settled" },
      { owner: { runId: "run_1" }, type: "usage.recorded", usage: spent },
    ]);
  });

  it("records what an empty answer it reissued spent, beside the kept answer's usage", async () => {
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(billedEmpty("other"))
      .mockImplementation(async () => reply("Here it is."));

    expect(flatFacts(await runTurn(doStream))).toEqual([
      { owner: { turnId: "turn_0" }, runId: "run_0", type: "model.requested" },
      { attempt: 0, modelId: "m", runId: "run_0", type: "model.started" },
      { attempt: 0, error: expect.anything(), runId: "run_0", type: "model.retried" },
      { kind: "model", owner: { runId: "run_0" }, type: "usage.recorded", usage: billed },
      { attempt: 1, modelId: "m", runId: "run_0", type: "model.started" },
      expect.objectContaining({ outcome: "completed", runId: "run_0", type: "model.settled" }),
      { kind: "model", owner: { runId: "run_0" }, type: "usage.recorded", usage: spent },
    ]);
  });

  it("records what an empty answer that published reasoning spent on the run it gave up", async () => {
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(
        billedEmpty("other", [
          { id: "r", type: "reasoning-start" },
          { delta: "Checking the report.", id: "r", type: "reasoning-delta" },
          { id: "r", type: "reasoning-end" },
        ]),
      )
      .mockImplementation(async () => reply("Here it is."));

    expect(flatFacts(await runTurn(doStream))).toMatchObject([
      { runId: "run_0", type: "model.requested" },
      { attempt: 0, runId: "run_0", type: "model.started" },
      { outcome: "abandoned", runId: "run_0", type: "model.settled" },
      { owner: { runId: "run_0" }, type: "usage.recorded", usage: billed },
      { runId: "run_1", type: "model.requested" },
      { attempt: 1, runId: "run_1", type: "model.started" },
      { outcome: "completed", runId: "run_1", type: "model.settled" },
      { owner: { runId: "run_1" }, type: "usage.recorded", usage: spent },
    ]);
  });

  it("fails the run with what the answer it discarded spent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const facts = await runTurn(async () => billedEmpty("content-filter"));

    expect(flatFacts(facts.slice(-2))).toMatchObject([
      { outcome: "failed", runId: "run_0", type: "model.settled" },
      { owner: { runId: "run_0" }, type: "usage.recorded", usage: billed },
    ]);
  });

  it("stops before requesting a replacement run when steering arrived during a failed tool-input attempt", async () => {
    const steering = new AbortController();
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockImplementationOnce(async () =>
        terminated([
          { id: "call_0", toolName: "lookup", type: "tool-input-start" },
          { delta: '{"query":', id: "call_0", type: "tool-input-delta" },
        ]),
      )
      .mockImplementation(async () => reply("Should not run."));

    const { facts, result } = await runStep(doStream, {
      onEvent: (event) => {
        if (event.type === "call.input") steering.abort();
      },
      steeringSignal: steering.signal,
    });

    expect(steering.signal.aborted).toBe(true);
    expect(result.outcome).toEqual({ kind: "continue", checkpoint: true });
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(flatFacts(facts)).toMatchObject([
      { runId: "run_0", type: "model.requested" },
      { attempt: 0, runId: "run_0", type: "model.started" },
      { outcome: "abandoned", runId: "run_0", type: "model.settled" },
    ]);
  });

  it("interrupts step 1 mid-reasoning on steering even after step 0 streamed pre-tool narration", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const step0 = await createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () =>
        new MockLanguageModelV4({
          doStream: async () =>
            streamChunks([
              { type: "stream-start", warnings: [] },
              { id: "t0", type: "text-start" },
              { delta: "Let me look that up.", id: "t0", type: "text-delta" },
              { id: "t0", type: "text-end" },
              { input: "{}", toolCallId: "call_0", toolName: "lookup", type: "tool-call" },
              { finishReason: { raw: undefined, unified: "tool-calls" }, type: "finish", usage },
            ]),
        }),
      tools: lookupTools(),
    })(sessionOf("per-step-steering"), { message: "Alice asks for the weekly summary." });
    expect(step0.outcome).toEqual({ kind: "continue" });

    const steering = new AbortController();
    const step1Events: SessionEvent[] = [];
    const step1 = await createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        step1Events.push(event);
        if (event.type === "content.delta" && event.data.kind === "reasoning") steering.abort();
      }),
      resolveModel: async () =>
        new MockLanguageModelV4({
          doStream: async () =>
            streamChunks([
              { type: "stream-start", warnings: [] },
              { id: "r1", type: "reasoning-start" },
              { delta: "Thinking about step 1", id: "r1", type: "reasoning-delta" },
              { id: "r1", type: "reasoning-end" },
              { id: "t1", type: "text-start" },
              { delta: "Should not stream.", id: "t1", type: "text-delta" },
              { id: "t1", type: "text-end" },
              { finishReason: { raw: undefined, unified: "stop" }, type: "finish", usage },
            ]),
        }),
      steeringSignal: steering.signal,
      tools: lookupTools(),
    })(step0.session);

    expect(steering.signal.aborted).toBe(true);
    expect(step1.outcome).toEqual({ kind: "continue", checkpoint: true });
    expect(step1Events.some((e) => e.type === "content.delta" && e.data.kind === "text")).toBe(
      false,
    );
    expect(flatFacts(step1Events.filter((event) => event.type.startsWith("model.")))).toMatchObject(
      [
        { runId: "run_1", type: "model.requested" },
        { attempt: 0, runId: "run_1", type: "model.started" },
        { finishReason: "other", outcome: "completed", runId: "run_1", type: "model.settled" },
      ],
    );
  });
});

describe("run attributes", () => {
  it("tags the turn's run with what its model call spent, through the sink it's given", async () => {
    const setAttributes = vi.fn(async () => {});
    await createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () =>
        new MockLanguageModelV4({ doStream: async () => reply("Here it is.") }),
      setAttributes,
      tools: lookupTools(),
    })(sessionOf("attributes"), { message: "Alice asks for the weekly summary." });

    expect(setAttributes).toHaveBeenCalledTimes(1);
    expect(setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        "$eve.input_tokens": 10,
        "$eve.output_tokens": 2,
        "$eve.tool_count": 1,
      }),
    );
  });

  it("tags the turn's run with what a discarded failing answer spent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setAttributes = vi.fn(async () => {});
    await createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () =>
        new MockLanguageModelV4({ doStream: async () => billedEmpty("content-filter") }),
      setAttributes,
      tools: new Map(),
    })(sessionOf("failed-attributes"), { message: "Alice asks for the weekly summary." });

    expect(setAttributes).toHaveBeenCalledTimes(1);
    expect(setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        "$eve.cache_read_tokens": 2_000,
        "$eve.cost_usd": 0.05,
        "$eve.input_tokens": 12_000,
        "$eve.output_tokens": 300,
      }),
    );
  });

  it("keeps early inline-call usage attributes when cancelled after a prior retried attempt", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const abortController = new AbortController();
    const setAttributes = vi.fn(async () => {});
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(billedEmpty("other"))
      .mockResolvedValueOnce(lookupCall());

    await expect(
      createBareStepRunner({
        abortSignal: abortController.signal,
        agent: { model: { id: "m" } },
        handleEvent: async () => {},
        resolveModel: async () => new MockLanguageModelV4({ doStream }),
        setAttributes,
        tools: lookupTools(async () => {
          abortController.abort();
          return "The weekly summary.";
        }),
      })(sessionOf("early-cancel-attributes"), { message: "Alice asks for the weekly summary." }),
    ).rejects.toThrow();

    expect(setAttributes).toHaveBeenCalledTimes(1);
    expect(setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        "$eve.cache_read_tokens": 2_000,
        "$eve.cost_usd": 0.05,
        "$eve.input_tokens": 12_010,
        "$eve.output_tokens": 302,
      }),
    );
  });

  it("skips usage attributes when a later step in the same turn fails without spending tokens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setAttributes = vi.fn(async () => {});
    const doStream = vi
      .fn<MockLanguageModelV4["doStream"]>()
      .mockResolvedValueOnce(lookupCall())
      .mockRejectedValueOnce(badRequest());
    const kernel = createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      setAttributes,
      tools: lookupTools(),
    });

    const first = await kernel(sessionOf("later-step-zero-spend"), {
      message: "Alice asks for the weekly summary.",
    });
    expect(first.outcome.kind).toBe("continue");
    setAttributes.mockClear();

    await kernel(first.session, {});

    expect(setAttributes).not.toHaveBeenCalled();
  });
});

describe("a failed model call", () => {
  it("keeps the person's message in history", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const events: SessionEvent[] = [];
    const setAttributes = vi.fn(async () => {});
    const message = "Alice asks for the weekly summary.";
    const result = await createBareStepRunner({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => void events.push(event)),
      resolveModel: async () =>
        new MockLanguageModelV4({
          doStream: async () => {
            throw badRequest();
          },
        }),
      setAttributes,
      tools: new Map(),
    })(sessionOf("failed-call"), { message });

    expect(setAttributes).not.toHaveBeenCalled();
    expect(events.find((event) => event.type === "model.settled")).toMatchObject({
      data: { outcome: "failed" },
    });
    expect(result.session.history).toContainEqual(
      expect.objectContaining({ content: message, role: "user" }),
    );
  });
});

describe("image rejection recovery", () => {
  it("strips history images once on a rejection so later turns don't resend them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sandbox = mockSandbox();
    const fileCounts: number[] = [];
    const prompts: string[] = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      fileCounts.push(
        options.prompt.flatMap((msg) =>
          Array.isArray(msg.content) ? msg.content.filter((part) => part.type === "file") : [],
        ).length,
      );
      if (fileCounts.length === 1) {
        throw badRequest(
          "https://api.anthropic.com/v1/messages",
          JSON.stringify({
            error: {
              message:
                "messages.0.content.1.image: image dimensions exceed max allowed size for many-image requests: 3000 pixels",
              type: "invalid_request_error",
            },
            type: "error",
          }),
        );
      }
      return reply("Recovered.");
    });

    const ctx = new ContextContainer();
    ctx.set(SandboxKey, sandbox.access);
    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [sandboxAttachmentsHarness],
      hostPorts: {
        host: {
          attachments: {
            ...NOOP_ATTACHMENTS,
            hydrateSandboxAttachments,
            stageAttachmentsToSandbox,
            stageHistoryAttachments,
            stageToolResultMedia,
          },
        },
      },
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });

    const first = await contextStorage.run(ctx, () =>
      kernel(sessionOf("image-recovery"), {
        message: [
          { text: "Compare these screenshots.", type: "text" },
          {
            data: pngBytes(3456, 2234),
            filename: "retina.png",
            mediaType: "image/png",
            type: "file",
          },
          { data: pngBytes(800, 600), filename: "thumb.png", mediaType: "image/png", type: "file" },
        ],
      }),
    );
    expect(fileCounts).toEqual([2, 0]);
    expect(prompts[1]).toMatch(/Omitted image \/workspace\/\.eve\/attachments\/[^ ]+\/retina\.png/);
    expect(JSON.stringify(first.session.history)).not.toContain('"type":"file"');

    await contextStorage.run(ctx, () =>
      kernel(first.session, {
        message: [
          { text: "And this one?", type: "text" },
          { data: pngBytes(640, 480), filename: "new.png", mediaType: "image/png", type: "file" },
        ],
      }),
    );
    expect(fileCounts).toEqual([2, 0, 1]);
  });

  it("applies AgentSessionRuntimeOverridesKey.reasoning over reference/agent reasoning while letting length-truncation recovery lower it", async () => {
    const seenReasoning: Array<unknown> = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      seenReasoning.push((options as { readonly reasoning?: unknown }).reasoning);
      if (seenReasoning.length === 1) {
        return streamChunks([
          { type: "stream-start", warnings: [] },
          { id: "r", type: "reasoning-start" },
          { delta: "Still working through the outline.", id: "r", type: "reasoning-delta" },
          { id: "r", type: "reasoning-end" },
          { finishReason: { raw: "max_tokens", unified: "length" }, type: "finish", usage },
        ]);
      }
      return reply("Finished.");
    });

    const ctx = new ContextContainer();
    ctx.set(AgentSessionRuntimeOverridesKey, { reasoning: "xhigh" });
    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-opus-5.5", reasoning: "medium" }, reasoning: "high" },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });

    const result = await contextStorage.run(ctx, () =>
      kernel(sessionOf("reasoning-precedence"), { message: "Summarize the release checklist." }),
    );
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Finished." } });
    expect(seenReasoning).toEqual(["xhigh", "low"]);
  });

  it("forwards toolChoice and chunk timeouts from harness request stage into model doStream", async () => {
    const { defineHarness } = await import("#shared/harness-definition.js");
    const { validateHarnessRequest } = await import("#shared/validate-harness-request.js");
    const seenToolChoices: unknown[] = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      seenToolChoices.push(options.toolChoice);
      return seenToolChoices.length === 1 ? lookupCall() : reply("Done.");
    });

    const ctx = new ContextContainer();
    const kernel = createBareStepRunner({
      agent: {
        harness: defineHarness({
          request: async (requestCtx, below) => {
            const base = await below();
            return {
              ...base,
              timeout: { chunkMs: 5_000, firstChunkMs: 10_000 },
              toolChoice: requestCtx.step === 0 ? { tool: "lookup" } : "auto",
            };
          },
        }),
        model: { id: "anthropic/claude-opus-5.5" },
      },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map([
        [
          "lookup",
          {
            description: "Look up data",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "lookup",
          },
        ],
      ]),
    });

    const result = await contextStorage.run(ctx, () =>
      kernel(sessionOf("tool-choice-timeouts"), { message: "Check lookup." }),
    );
    expect(result.outcome).toEqual({ kind: "continue" });
    expect(seenToolChoices).toEqual([{ toolName: "lookup", type: "tool" }]);

    const { DefinitionFailedError } = await import("#shared/definition-error.js");
    const { refreshSwitchedRequest, streamModelAttempt } =
      await import("#execution/model-port/call/attempt-helpers.js");

    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], toolChoice: "invalid", tools: {} },
        "test",
      ),
    ).toThrow(DefinitionFailedError);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], toolChoice: "required", tools: {} },
        "test",
      ),
    ).toThrow(DefinitionFailedError);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], toolChoice: { tool: "missing" }, tools: {} },
        "test",
      ),
    ).toThrow(DefinitionFailedError);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], timeout: "invalid", tools: {} },
        "test",
      ),
    ).toThrow(/timeout/);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], timeout: { firstChunkMs: 0 }, tools: {} },
        "test",
      ),
    ).toThrow(/timeout\.firstChunkMs/);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], timeout: { firstChunkMs: 2_147_483_648 }, tools: {} },
        "test",
      ),
    ).toThrow(/timeout\.firstChunkMs/);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], timeout: { chunkMs: -1 }, tools: {} },
        "test",
      ),
    ).toThrow(/timeout\.chunkMs/);
    expect(() =>
      validateHarnessRequest(
        { instructions: [], messages: [], timeout: { chunkMs: 2_147_483_648 }, tools: {} },
        "test",
      ),
    ).toThrow(/timeout\.chunkMs/);
    for (const invalidTotal of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() =>
        validateHarnessRequest(
          { instructions: [], messages: [], timeout: { totalMs: invalidTotal }, tools: {} },
          "test",
        ),
      ).toThrow(/timeout\.totalMs/);
    }

    expect(() =>
      validateHarnessRequest(
        { allowEmptyStop: "false", instructions: [], messages: [], tools: {} },
        "test",
      ),
    ).toThrow(/allowEmptyStop/);

    const switched = refreshSwitchedRequest(
      {
        allowEmptyStop: false,
        instructions: [],
        messages: [],
        timeout: { chunkMs: 4_000, firstChunkMs: 5_000, totalMs: 30_000 },
        toolChoice: "none",
        tools: {},
      },
      new Set(["allowEmptyStop", "timeout", "toolChoice"]),
    );
    expect(switched.allowEmptyStop).toBe(false);
    expect(switched.toolChoice).toBe("none");
    expect(switched.timeout).toEqual({ chunkMs: 4_000, firstChunkMs: 5_000, totalMs: 30_000 });

    expect(() =>
      streamModelAttempt(
        { timeout: { chunkMs: 2_147_483_648 } },
        { messages: [], model: {} as never, tools: {} },
      ),
    ).toThrow(DefinitionFailedError);
    expect(() =>
      streamModelAttempt(
        { timeout: { totalMs: 0 } },
        { messages: [], model: {} as never, tools: {} },
      ),
    ).toThrow(DefinitionFailedError);
    expect(() =>
      streamModelAttempt(
        { toolChoice: { tool: "missing" } },
        { messages: [], model: {} as never, tools: {} },
      ),
    ).toThrow(DefinitionFailedError);

    let abortReason: unknown;
    const slowModel = new MockLanguageModelV4({
      doStream: async ({ abortSignal }) =>
        await new Promise((_, reject) => {
          abortSignal?.addEventListener(
            "abort",
            () => {
              abortReason = abortSignal.reason;
              reject(abortSignal.reason);
            },
            { once: true },
          );
        }),
    });
    const timedOut = streamModelAttempt(
      { timeout: { totalMs: 25 } },
      { messages: [{ content: "hi", role: "user" }], model: slowModel },
    );
    const seenPartTypes: string[] = [];
    for await (const part of timedOut.fullStream) {
      seenPartTypes.push(part.type);
    }
    expect(abortReason).toBeDefined();
    expect((abortReason as { readonly name?: string }).name).toBe("TimeoutError");
    expect(seenPartTypes.some((t) => t === "abort" || t === "error")).toBe(true);
  });

  it("defaults firstChunkMs to 240,000 ms and chunkMs to 360,000 ms so two stalled attempts fit within 800 s", async () => {
    vi.useFakeTimers();
    try {
      const { streamModelAttempt } = await import("#execution/model-port/call/attempt-helpers.js");
      let firstAbortReason: unknown;
      const firstEntered = Promise.withResolvers<void>();
      const silentModel = new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => ({
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              firstEntered.resolve();
              abortSignal?.addEventListener(
                "abort",
                () => {
                  firstAbortReason = abortSignal.reason;
                  controller.error(abortSignal.reason);
                },
                { once: true },
              );
            },
          }),
        }),
      });
      const firstAttempt = streamModelAttempt(
        {},
        { messages: [{ content: "hi", role: "user" }], model: silentModel },
      );
      const firstConsumed = (async () => {
        for await (const _part of firstAttempt.fullStream) {
        }
      })();
      await firstEntered.promise;
      await vi.advanceTimersByTimeAsync(239_999);
      expect(firstAbortReason).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await firstConsumed;
      expect((firstAbortReason as { readonly name?: string }).name).toBe("TimeoutError");

      let chunkAbortReason: unknown;
      const chunkEntered = Promise.withResolvers<void>();
      const midStreamStallModel = new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => ({
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({ id: "t_1", type: "text-start" });
              controller.enqueue({ delta: "Hi", id: "t_1", type: "text-delta" });
              chunkEntered.resolve();
              abortSignal?.addEventListener(
                "abort",
                () => {
                  chunkAbortReason = abortSignal.reason;
                  controller.error(abortSignal.reason);
                },
                { once: true },
              );
            },
          }),
        }),
      });
      const chunkAttempt = streamModelAttempt(
        {},
        { messages: [{ content: "hi", role: "user" }], model: midStreamStallModel },
      );
      const chunkConsumed = (async () => {
        for await (const _part of chunkAttempt.fullStream) {
        }
      })();
      await chunkEntered.promise;
      await vi.advanceTimersByTimeAsync(359_999);
      expect(chunkAbortReason).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await chunkConsumed;
      expect((chunkAbortReason as { readonly name?: string }).name).toBe("TimeoutError");
    } finally {
      vi.useRealTimers();
    }
  });
});
