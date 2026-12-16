// @linux-only: model attempt retry accounting
import { APICallError, jsonSchema, TypeValidationError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AgentSessionRuntimeOverridesKey, SandboxKey } from "#context/keys.js";
import { createTestKernel } from "#testing/kernel.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import type { HarnessSession } from "#harness/types.js";
import { eachEvent } from "#testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 2, total: 2 },
};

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

const reply = (text: string): StreamPart[] => [
  { type: "stream-start", warnings: [] },
  { id: "t", type: "text-start" },
  { delta: text, id: "t", type: "text-delta" },
  { id: "t", type: "text-end" },
  { finishReason: { raw: undefined, unified: "stop" }, type: "finish", usage },
];

const overloaded = (): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { error: { message: "Overloaded", type: "overloaded_error" }, type: "error" },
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
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "http:attempts",
    history: [],
    sessionId: "attempts",
  };
  const result = await createTestKernel({
    agent: { model: { id: "m" } },
    handleEvent: eachEvent(async (event) => {
      events.push(event);
      options.onEvent?.(event);
    }),
    resolveModel: async () => new MockLanguageModelV4({ doStream }),
    steeringSignal: options.steeringSignal,
    tools: new Map([
      [
        "lookup",
        {
          description: "Looks up a report.",
          execute: options.execute ?? (async () => "The weekly summary."),
          inputSchema: jsonSchema({ type: "object" }),
          name: "lookup",
        },
      ],
    ]),
  })(session, { message: "Alice asks for the weekly summary." });
  return {
    facts: events.filter(
      (event) => event.type.startsWith("model.") || event.type === "usage.recorded",
    ),
    result,
  };
}

async function runTurn(
  doStream: MockLanguageModelV4["doStream"],
  execute?: () => Promise<string>,
): Promise<SessionEvent[]> {
  return (await runStep(doStream, { execute })).facts;
}

const spent = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 10, outputTokens: 2 };

const billedEmpty = (
  finish: "other" | "content-filter",
  before: readonly StreamPart[] = [],
): StreamResult =>
  streamOf([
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
const billed = {
  cacheReadTokens: 2_000,
  cacheWriteTokens: 0,
  costUsd: 0.05,
  inputTokens: 12_000,
  outputTokens: 300,
};

const terminated = (before: readonly StreamPart[] = []): StreamResult =>
  streamOf([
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

const malformed = (): StreamResult => ({
  stream: new ReadableStream<StreamPart>({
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
      .mockImplementation(async () => streamOf(reply("Recovered.")));
    const kernel = createTestKernel({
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
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
      streamOf([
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

    const facts = await runTurn(doStream);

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
        .mockImplementation(async () => streamOf(reply("Here it is.")));

      const facts = await runTurn(doStream);

      expect(facts.map(({ data, type }) => ({ type, ...data }))).toMatchObject([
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
      .mockImplementation(async () => streamOf(reply("Here it is.")));

    const facts = await runTurn(doStream, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(facts.map(({ data, type }) => ({ type, ...data }))).toMatchObject([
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
      .mockImplementation(async () => streamOf(reply("Here it is.")));

    const facts = await runTurn(doStream);

    expect(facts.map(({ data, type }) => ({ type, ...data }))).toEqual([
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
      .mockImplementation(async () => streamOf(reply("Here it is.")));

    const facts = await runTurn(doStream);

    expect(facts.map(({ data, type }) => ({ type, ...data }))).toMatchObject([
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

    expect(facts.slice(-2).map(({ data, type }) => ({ type, ...data }))).toMatchObject([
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
      .mockImplementation(async () => streamOf(reply("Should not run.")));

    const { facts, result } = await runStep(doStream, {
      onEvent: (event) => {
        if (event.type === "call.input") steering.abort();
      },
      steeringSignal: steering.signal,
    });

    expect(steering.signal.aborted).toBe(true);

    expect(result.outcome).toEqual({ kind: "continue", checkpoint: true });
    expect(doStream).toHaveBeenCalledTimes(1);
    expect(facts.map(({ data, type }) => ({ type, ...data }))).toMatchObject([
      { runId: "run_0", type: "model.requested" },
      { attempt: 0, runId: "run_0", type: "model.started" },
      { outcome: "abandoned", runId: "run_0", type: "model.settled" },
    ]);
  });
});

const lookupCall = (): StreamResult =>
  streamOf([
    { type: "stream-start", warnings: [] },
    { input: "{}", toolCallId: "call_0", toolName: "lookup", type: "tool-call" },
    { finishReason: { raw: undefined, unified: "tool-calls" }, type: "finish", usage },
  ]);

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

describe("run attributes", () => {
  it("tags the turn's run with what its model call spent, through the sink it's given", async () => {
    const setAttributes = vi.fn(async () => {});
    await createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () =>
        new MockLanguageModelV4({ doStream: async () => streamOf(reply("Here it is.")) }),
      setAttributes,
      tools: lookupTools(),
    })(
      {
        compaction: {},
        continuationToken: "http:attributes",
        history: [],
        sessionId: "attributes",
      },
      { message: "Alice asks for the weekly summary." },
    );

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
    await createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () =>
        new MockLanguageModelV4({ doStream: async () => billedEmpty("content-filter") }),
      setAttributes,
      tools: new Map(),
    })(
      {
        compaction: {},
        continuationToken: "http:failed-attributes",
        history: [],
        sessionId: "failed-attributes",
      },
      { message: "Alice asks for the weekly summary." },
    );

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
      createTestKernel({
        abortSignal: abortController.signal,
        agent: { model: { id: "m" } },
        handleEvent: async () => {},
        resolveModel: async () => new MockLanguageModelV4({ doStream }),
        setAttributes,
        tools: lookupTools(async () => {
          abortController.abort();
          return "The weekly summary.";
        }),
      })(
        {
          compaction: {},
          continuationToken: "http:early-cancel-attributes",
          history: [],
          sessionId: "early-cancel-attributes",
        },
        { message: "Alice asks for the weekly summary." },
      ),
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
      .mockRejectedValueOnce(
        new APICallError({
          isRetryable: false,
          message: "Bad Request",
          requestBodyValues: {},
          statusCode: 400,
          url: "https://provider.example/v1/messages",
        }),
      );
    const kernel = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      setAttributes,
      tools: lookupTools(),
    });

    const first = await kernel(
      {
        compaction: {},
        continuationToken: "http:later-step-zero-spend",
        history: [],
        sessionId: "later-step-zero-spend",
      },
      { message: "Alice asks for the weekly summary." },
    );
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
    const result = await createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: eachEvent(async (event) => {
        events.push(event);
      }),
      resolveModel: async () =>
        new MockLanguageModelV4({
          doStream: async () => {
            throw new APICallError({
              isRetryable: false,
              message: "Bad Request",
              requestBodyValues: {},
              statusCode: 400,
              url: "https://provider.example/v1/messages",
            });
          },
        }),
      setAttributes,
      tools: new Map(),
    })(
      {
        compaction: {},
        continuationToken: "http:failed-call",
        history: [],
        sessionId: "failed-call",
      },
      { message },
    );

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
        throw new APICallError({
          isRetryable: false,
          message: "Bad Request",
          requestBodyValues: {},
          responseBody: JSON.stringify({
            error: {
              message:
                "messages.0.content.1.image: image dimensions exceed max allowed size for many-image requests: 3000 pixels",
              type: "invalid_request_error",
            },
            type: "error",
          }),
          statusCode: 400,
          url: "https://api.anthropic.com/v1/messages",
        });
      }
      return streamOf(reply("Recovered."));
    });

    const ctx = new ContextContainer();
    ctx.set(SandboxKey, sandbox.access);
    const kernel = createTestKernel({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });
    const initial: HarnessSession = {
      compaction: {},
      continuationToken: "http:image-recovery",
      history: [],
      sessionId: "image-recovery",
    };

    const first = await contextStorage.run(ctx, () =>
      kernel(initial, {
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
        return streamOf([
          { type: "stream-start", warnings: [] },
          { id: "r", type: "reasoning-start" },
          { delta: "Still working through the outline.", id: "r", type: "reasoning-delta" },
          { id: "r", type: "reasoning-end" },
          { finishReason: { raw: "max_tokens", unified: "length" }, type: "finish", usage },
        ]);
      }
      return streamOf(reply("Finished."));
    });

    const ctx = new ContextContainer();
    ctx.set(AgentSessionRuntimeOverridesKey, { reasoning: "xhigh" });
    const kernel = createTestKernel({
      agent: { model: { id: "anthropic/claude-opus-5.5", reasoning: "medium" }, reasoning: "high" },
      handleEvent: async () => {},
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:reasoning-precedence",
      history: [],
      sessionId: "reasoning-precedence",
    };

    const result = await contextStorage.run(ctx, () =>
      kernel(session, { message: "Summarize the release checklist." }),
    );
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Finished." } });
    expect(seenReasoning).toEqual(["xhigh", "low"]);
  });
});
