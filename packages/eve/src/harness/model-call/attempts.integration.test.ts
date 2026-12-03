// @linux-only: model attempt retry accounting
import { APICallError, jsonSchema, TypeValidationError } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import { foldPublication } from "#harness/session-machine/current.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { pngBytes } from "#internal/testing/media-fixtures.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import type { HarnessSession } from "#harness/types.js";
import { eachEvent } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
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
  doStream: MockLanguageModelV3["doStream"],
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
    resolveModel: async () => new MockLanguageModelV3({ doStream }),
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
  doStream: MockLanguageModelV3["doStream"],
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
  it.each([
    { failure: overloaded, message: "overloaded" },
    { failure: terminated, message: "ended before the response finished" },
    { failure: malformed, message: "Type validation failed" },
  ])(
    "retries an attempt that published nothing in the same run, and says so ($message)",
    async ({ failure, message }) => {
      const doStream = vi
        .fn<MockLanguageModelV3["doStream"]>()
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

  it("completes a model call after retrying a rejected image as its sandbox path", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const message =
      "At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels";
    const upstream = new APICallError({
      data: { error: { message, type: "invalid_request_error" } },
      message: "Bad Request",
      requestBodyValues: {},
      statusCode: 400,
      url: "https://provider.example/v1/messages",
    });
    const rejection = Object.assign(new Error("Invalid request", { cause: upstream }), {
      name: "GatewayInvalidRequestError",
      statusCode: 400,
    });
    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce(streamOf(reply("Here it is.")));
    const ctx = new ContextContainer();
    const sandbox = mockSandbox();
    ctx.set(SandboxKey, sandbox.access);
    const run = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async (publication) => {
        foldPublication(ctx, publication);
      },
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
      tools: new Map(),
    });
    const result = await contextStorage.run(ctx, () =>
      run(
        {
          compaction: {},
          continuationToken: "http:rejected-image",
          history: [],
          sessionId: "rejected-image",
        },
        {
          message: [
            { text: "Describe this attachment.", type: "text" },
            {
              data: pngBytes(4000, 64),
              filename: "chart.png",
              mediaType: "image/png",
              type: "file",
            },
          ],
        },
      ),
    );

    expect(doStream).toHaveBeenCalledTimes(2);
    const [initial, retry] = doStream.mock.calls.map(([call]) => call.prompt);
    const userParts = (prompt: NonNullable<typeof initial>) =>
      prompt.flatMap((message) => (message.role === "user" ? message.content : []));
    expect(userParts(initial!)).toContainEqual(
      expect.objectContaining({ mediaType: "image/png", type: "file" }),
    );
    expect(userParts(retry!)).not.toContainEqual(expect.objectContaining({ type: "file" }));
    expect(JSON.stringify(retry)).toContain(`Attached file ${sandbox.writes[0]?.path} (image/png)`);
    expect(JSON.stringify(retry)).toContain("rejected an image");
    expect(result.session.history).toContainEqual(
      expect.objectContaining({
        content: [expect.objectContaining({ text: "Here it is.", type: "text" })],
        role: "assistant",
      }),
    );
  });

  it("gives up a run whose attempt published output, and its replacement counts on", async () => {
    const execute = vi.fn(async () => "The weekly summary.");
    const doStream = vi
      .fn<MockLanguageModelV3["doStream"]>()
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
      .fn<MockLanguageModelV3["doStream"]>()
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
      .fn<MockLanguageModelV3["doStream"]>()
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
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(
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

    expect(result.steered).toBe(true);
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
        new MockLanguageModelV3({ doStream: async () => streamOf(reply("Here it is.")) }),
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
        new MockLanguageModelV3({ doStream: async () => billedEmpty("content-filter") }),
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
      .fn<MockLanguageModelV3["doStream"]>()
      .mockResolvedValueOnce(billedEmpty("other"))
      .mockResolvedValueOnce(lookupCall());

    await expect(
      createTestKernel({
        abortSignal: abortController.signal,
        agent: { model: { id: "m" } },
        handleEvent: async () => {},
        resolveModel: async () => new MockLanguageModelV3({ doStream }),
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
      .fn<MockLanguageModelV3["doStream"]>()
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
      resolveModel: async () => new MockLanguageModelV3({ doStream }),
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
    expect(typeof first.next).toBe("function");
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
        new MockLanguageModelV3({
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
