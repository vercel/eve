import { describe, expect, it } from "vitest";
import type { EveModelMessage } from "#shared/eve-message.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { deserializeValidatedCoreEntries } from "#context/serialize.js";
import { runCallStage, stackOf } from "#definitions/harness/stack.js";
import { EmptyModelResponseError } from "#execution/model-port/call/errors.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { createModelCallError } from "#shared/model-error.js";
import {
  defineHarness,
  type HarnessCompactionCallContext,
  type HarnessRequest,
  type HarnessTool,
  type HarnessTurnCallContext,
} from "#shared/harness-definition.js";

function apiError(message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), {
    isRetryable: false,
    name: "AI_APICallError",
    statusCode: 400,
    ...extra,
  });
}

function unsupportedWebSearchError(): Error {
  const body = {
    error: {
      message:
        "Invalid value: 'web_search_call.action.sources'. Supported values are: 'reasoning.encrypted_content'.",
      param: "include",
    },
  };
  return apiError(body.error.message, { data: body, responseBody: JSON.stringify(body) });
}

function makeRequest(overrides: Partial<HarnessRequest> = {}): HarnessRequest {
  return { instructions: [], messages: [], tools: {}, ...overrides };
}

function makeTurnCallCtx(
  overrides: Partial<Omit<HarnessTurnCallContext, "request">> & {
    readonly request?: Partial<HarnessRequest>;
  } = {},
): HarnessTurnCallContext {
  const { request, ...rest } = overrides;
  return {
    compact: async () => true,
    getEstimatedInputTokens: async () => undefined,
    getTasks: async () => undefined,
    hasEmittedOutput: false,
    model: { id: "anthropic/claude-sonnet-4" },
    purpose: "turn",
    request: makeRequest(request),
    rewriteHistory: () => {},
    sessionId: "sess-policy",
    step: 0,
    turnId: "turn-policy",
    ...rest,
  };
}

function makeCompactionCallCtx(
  overrides: Partial<Omit<HarnessCompactionCallContext, "request">> & {
    readonly request?: Partial<HarnessRequest>;
  } = {},
): HarnessCompactionCallContext {
  const { request, ...rest } = overrides;
  return {
    getEstimatedInputTokens: async () => undefined,
    getTasks: async () => undefined,
    hasEmittedOutput: false,
    model: { id: "anthropic/claude-sonnet-4" },
    purpose: "compaction",
    request: makeRequest(request),
    sessionId: "sess-policy",
    step: 0,
    turnId: "turn-policy",
    ...rest,
  };
}

const DEFAULT_STACK = stackOf([{ harness: defaultCoreHarness, label: "eve" }]);
const MENU_TOOLS: Readonly<Record<string, HarnessTool>> = {
  lookup: {
    description: "Look up a record.",
    name: "lookup",
    visibility: "direct",
  },
  web_search: {
    description: "Search the web.",
    name: "web_search",
    visibility: "direct",
  },
};

const inContext = <T>(ctx: ContextContainer, fn: () => Promise<T>) => contextStorage.run(ctx, fn);

function instructionTexts(instructions: HarnessRequest["instructions"] | undefined): string[] {
  return (instructions ?? []).map((entry) => entry.text);
}

describe("policy-as-harness default model-call layers", () => {
  it("registers recovery state keys on import so cold-start deserialization retains persisted caps and disabled tools", async () => {
    const ctx = await deserializeValidatedCoreEntries({
      "eve/max-output-tokens": { "anthropic/claude-sonnet-4": 4096 },
      "eve/unsupported-provider-tools": { "anthropic/claude-sonnet-4": ["web_search"] },
    });
    const keys = [...ctx.entries()].map(([key]) => key.name);
    expect(keys).toContain("eve/max-output-tokens");
    expect(keys).toContain("eve/unsupported-provider-tools");

    const req = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
        async (shaped) => shaped,
      ),
    );
    expect(req.maxOutputTokens).toBe(4096);
    expect(Object.keys(req.tools ?? {})).toEqual(["lookup"]);
  });

  it("degradeImages strips inline images and rewrites turn history, and omits history rewrite during compaction", async () => {
    const imageMessages: EveModelMessage[] = [
      {
        content: [
          { text: "Look at this", type: "text" },
          { mediaType: "image/png", source: { data: "abc", kind: "base64" }, type: "file" },
        ],
        role: "user",
      },
    ];
    let rewritten: readonly EveModelMessage[] | undefined;
    let attempts = 0;

    const turnReq = await inContext(new ContextContainer(), () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({
          request: { messages: imageMessages },
          rewriteHistory: (fn) => {
            rewritten = fn(imageMessages);
          },
        }),
        async (req) => {
          if (++attempts === 1) {
            throw apiError("Could not process image: image exceeds 5 MB maximum");
          }
          return req;
        },
      ),
    );

    expect(attempts).toBe(2);
    expect(JSON.stringify(turnReq.messages)).toContain("Omitted image");
    expect(JSON.stringify(rewritten)).toContain("Omitted image");

    let compactionAttempts = 0;
    const compactionReq = await inContext(new ContextContainer(), () =>
      runCallStage(
        DEFAULT_STACK,
        makeCompactionCallCtx({ request: { messages: imageMessages } }),
        async (req) => {
          if (++compactionAttempts === 1) {
            throw apiError("Could not process image: image exceeds 5 MB maximum");
          }
          return req;
        },
      ),
    );
    expect(compactionAttempts).toBe(2);
    expect(JSON.stringify(compactionReq.messages)).toContain("Omitted image");
  });

  it("lets a user defineHarness({ call }) layer intercept image errors before defaultCoreHarness", async () => {
    const custom = defineHarness({
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (error instanceof Error && error.message.includes("image")) {
            return await below({
              instructions: [...ctx.request.instructions, { text: "custom-resized-image" }],
            });
          }
          throw error;
        }
      },
    });
    const stack = stackOf([
      { harness: defaultCoreHarness, label: "eve" },
      { harness: custom, label: "user" },
    ]);
    let calls = 0;

    const finalReq = await inContext(new ContextContainer(), () =>
      runCallStage(stack, makeTurnCallCtx(), async (req) => {
        if (++calls === 1) throw new Error("Could not process image: image exceeds 5 MB maximum");
        return req;
      }),
    );

    expect(calls).toBe(2);
    expect(instructionTexts(finalReq.instructions)).toEqual(["custom-resized-image"]);
  });

  it("supports a 6-line user model fallback chain guarded by ctx.hasEmittedOutput", async () => {
    const fallback = defineHarness({
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (ctx.hasEmittedOutput) throw error;
          return await below({ model: "openai/gpt-5.4" });
        }
      },
    });
    const stack = stackOf([
      { harness: fallback, label: "user" },
      { harness: defaultCoreHarness, label: "eve" },
    ]);

    const seenModels: (string | undefined)[] = [];
    const recovered = await inContext(new ContextContainer(), () =>
      runCallStage(stack, makeTurnCallCtx(), async (req) => {
        seenModels.push(typeof req.model === "string" ? req.model : undefined);
        if (seenModels.length === 1) throw apiError("provider outage");
        return "from-fallback";
      }),
    );
    expect(recovered).toBe("from-fallback");
    expect(seenModels).toEqual([undefined, "openai/gpt-5.4"]);

    let emitted = false;
    const streamedFailure = apiError("mid-stream disconnect");
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(
          stack,
          {
            ...makeTurnCallCtx(),
            get hasEmittedOutput() {
              return emitted;
            },
          },
          async () => {
            emitted = true;
            throw streamedFailure;
          },
        ),
      ),
    ).rejects.toBe(streamedFailure);
  });

  it("sizes omitted turn/compaction calls, persists lowered and null caps across calls, and honors null and explicit overrides", async () => {
    const ctx = new ContextContainer();
    const seen: (number | null | undefined)[] = [];

    const first = await inContext(ctx, () =>
      runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => {
        seen.push(req.maxOutputTokens);
        if (seen.length === 1) throw apiError("max_tokens must be less than or equal to 8192");
        return req.maxOutputTokens;
      }),
    );
    expect(first).toBe(8_192);
    expect(seen).toEqual([32_768, 8_192]);

    const persisted = await inContext(ctx, () =>
      runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => req.maxOutputTokens),
    );
    expect(persisted).toBe(8_192);

    const suppressed = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { maxOutputTokens: null } }),
        async (req) => req.maxOutputTokens,
      ),
    );
    expect(suppressed).toBeNull();

    const explicitSeen: (number | null | undefined)[] = [];
    await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { maxOutputTokens: 16_384 } }),
        async (req) => {
          explicitSeen.push(req.maxOutputTokens);
          if (explicitSeen.length === 1) {
            throw apiError("max_tokens must be less than or equal to 6000");
          }
          return "ok";
        },
      ),
    );
    expect(explicitSeen).toEqual([16_384, 6_000]);

    const nullFallbackSeen: (number | null | undefined)[] = [];
    await inContext(ctx, () =>
      runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => {
        nullFallbackSeen.push(req.maxOutputTokens);
        if (nullFallbackSeen.length === 1) {
          throw apiError("max_tokens must be less than or equal to 6000");
        }
        return req.maxOutputTokens;
      }),
    );
    expect(nullFallbackSeen).toEqual([6_000, null]);

    const cachedNull = await inContext(ctx, () =>
      runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => req.maxOutputTokens),
    );
    expect(cachedNull).toBeNull();

    const compactionCap = await inContext(new ContextContainer(), () =>
      runCallStage(DEFAULT_STACK, makeCompactionCallCtx(), async (req) => req.maxOutputTokens),
    );
    expect(compactionCap).toBe(8_192);
  });

  it("clamps discretionary sizing by model limits, calibrated input tokens, and media-aware estimation", async () => {
    const capFor = (ctx: HarnessTurnCallContext) =>
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, ctx, async (req) => req.maxOutputTokens),
      );

    expect(
      await capFor(
        makeTurnCallCtx({
          model: {
            contextWindowTokens: 200_000,
            id: "openai/small-output",
            maxOutputTokens: 12_000,
          },
        }),
      ),
    ).toBe(12_000);

    expect(
      await capFor(
        makeTurnCallCtx({ model: { contextWindowTokens: 16_000, id: "openai/tight-window" } }),
      ),
    ).toBe(4_096);

    expect(
      await capFor(
        makeTurnCallCtx({
          getEstimatedInputTokens: async () => 197_000,
          model: { contextWindowTokens: 200_000, id: "anthropic/claude-sonnet-4" },
          request: { messages: [{ content: "short", role: "user" }] },
        }),
      ),
    ).toBe(3_000);

    expect(
      await capFor(
        makeTurnCallCtx({
          model: { contextWindowTokens: 120_000, id: "anthropic/claude-sonnet-4" },
          request: {
            messages: [
              {
                content: [
                  { text: "Analyze", type: "text" },
                  {
                    mediaType: "image/png",
                    source: { data: "A".repeat(400_000), kind: "base64" },
                    type: "file",
                  },
                ],
                role: "user",
              },
            ],
          },
        }),
      ),
    ).toBe(30_000);
  });

  it("disables rejected provider tools, persists the filtered menu across calls, and preserves it on empty-response nudges", async () => {
    const ctx = new ContextContainer();
    let calls = 0;

    const recoveredReq = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
        async (req) => {
          if (++calls === 1) throw unsupportedWebSearchError();
          return req;
        },
      ),
    );

    expect(calls).toBe(2);
    expect(Object.keys(recoveredReq.tools ?? {})).toEqual(["lookup"]);
    expect(instructionTexts(recoveredReq.instructions).at(-1)).toContain("web_search");

    const nextReq = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
        async (req) => req,
      ),
    );
    expect(Object.keys(nextReq.tools ?? {})).toEqual(["lookup"]);

    let nudgeCalls = 0;
    const nudgedReq = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({
          request: {
            messages: [
              {
                role: "assistant",
                content: [
                  {
                    callId: "srvtoolu_1",
                    input: { query: "weekly report" },
                    providerExecuted: true,
                    toolName: "web_search",
                    type: "tool-call",
                  },
                ],
              },
            ],
            tools: { lookup: MENU_TOOLS.lookup! },
          },
        }),
        async (req) => {
          if (++nudgeCalls === 1) {
            throw new EmptyModelResponseError({
              finishReason: "length",
              reasoningTail: "almost there",
            });
          }
          return req;
        },
      ),
    );

    expect(nudgeCalls).toBe(2);
    expect(nudgedReq.reasoning).toBe("low");
    expect(Object.keys(nudgedReq.tools ?? {})).toEqual(["lookup"]);
    expect(nudgedReq.messages).toEqual([
      {
        role: "assistant",
        content: [{ text: '[web_search call] {"query":"weekly report"}', type: "text" }],
      },
      {
        content: expect.stringContaining("almost there"),
        kind: "execution.retry",
        role: "user",
      },
    ]);
  });

  it("compactOnOverflow calls ctx.compact({ overflow: true }) once and retries, skipping if output was emitted", async () => {
    const compactCalls: ({ readonly overflow?: boolean } | undefined)[] = [];
    let calls = 0;

    const result = await inContext(new ContextContainer(), () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({
          compact: async (options) => {
            compactCalls.push(options);
            return true;
          },
        }),
        async () => {
          if (++calls === 1) {
            throw apiError("prompt is too long: 250000 tokens > 200000 maximum");
          }
          return "compacted-ok";
        },
      ),
    );

    expect(result).toBe("compacted-ok");
    expect(compactCalls).toEqual([{ overflow: true }]);
    expect(calls).toBe(2);

    const overflowErr = apiError("prompt is too long: 250000 tokens > 200000 maximum");
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, makeTurnCallCtx({ hasEmittedOutput: true }), async () => {
          throw overflowErr;
        }),
      ),
    ).rejects.toBe(overflowErr);
  });

  it("caps empty-response nudges across a max-output-token recovery", async () => {
    const messageCounts: number[] = [];
    const caps: (number | null | undefined)[] = [];
    const empty = new EmptyModelResponseError();
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (request) => {
          messageCounts.push(request.messages?.length ?? 0);
          caps.push(request.maxOutputTokens);
          if (caps.length === 4) throw apiError("max_tokens must be less than or equal to 8192");
          throw empty;
        }),
      ),
    ).rejects.toBe(empty);
    expect(caps).toEqual([32_768, 32_768, 32_768, 32_768, 8_192]);
    expect(messageCounts).toEqual([0, 1, 1, 1, 1]);
  });

  it("does not remove provider tools when the empty-response nudge is rejected", async () => {
    const ctx = new ContextContainer();
    const rejected = unsupportedWebSearchError();
    let calls = 0;
    await expect(
      inContext(ctx, () =>
        runCallStage(
          DEFAULT_STACK,
          makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
          async () => {
            if (calls++ === 0) throw new EmptyModelResponseError();
            throw rejected;
          },
        ),
      ),
    ).rejects.toBe(rejected);
    expect(calls).toBe(2);

    const nextReq = await inContext(ctx, () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
        async (req) => req,
      ),
    );
    expect(Object.keys(nextReq.tools ?? {})).toEqual(["lookup", "web_search"]);
  });

  it("drops all default recovery and discretionary sizing layers under extends: false", async () => {
    const stack = stackOf(
      [{ harness: defaultCoreHarness, implicit: true, label: "eve" }],
      undefined,
      { replaceDefaults: true },
    );
    const cap = await inContext(new ContextContainer(), () =>
      runCallStage(stack, makeTurnCallCtx(), async (req) => req.maxOutputTokens),
    );
    expect(cap).toBeUndefined();

    const rejected = apiError("Could not process image: image exceeds 5 MB maximum");
    let calls = 0;
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(stack, makeTurnCallCtx(), async () => {
          calls += 1;
          throw rejected;
        }),
      ),
    ).rejects.toBe(rejected);
    expect(calls).toBe(1);
  });

  it("recovers from semantic ModelErrorReason facts without inspecting raw provider bodies", async () => {
    let toolAttempts = 0;
    const toolReq = await inContext(new ContextContainer(), () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { tools: MENU_TOOLS } }),
        async (req) => {
          if (++toolAttempts === 1) {
            throw createModelCallError({
              message: "Tool unsupported",
              reason: { kind: "request_rejected", status: 400, unsupportedTools: ["web_search"] },
              retryable: false,
            });
          }
          return req;
        },
      ),
    );
    expect(toolAttempts).toBe(2);
    expect(Object.keys(toolReq.tools ?? {})).toEqual(["lookup"]);

    let imageAttempts = 0;
    const imageMessages: EveModelMessage[] = [
      {
        content: [
          { text: "check", type: "text" },
          { mediaType: "image/png", source: { data: "abc", kind: "base64" }, type: "file" },
        ],
        role: "user",
      },
    ];
    const imageReq = await inContext(new ContextContainer(), () =>
      runCallStage(
        DEFAULT_STACK,
        makeTurnCallCtx({ request: { messages: imageMessages } }),
        async (req) => {
          if (++imageAttempts === 1) {
            throw createModelCallError({
              message: "Image rejected",
              reason: { imageRejected: true, kind: "request_rejected", status: 400 },
              retryable: false,
            });
          }
          return req;
        },
      ),
    );
    expect(imageAttempts).toBe(2);
    expect(JSON.stringify(imageReq.messages)).toContain("Omitted image");

    let capAttempts = 0;
    const cap = await inContext(new ContextContainer(), () =>
      runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => {
        if (++capAttempts === 1) {
          throw createModelCallError({
            message: "Too many tokens",
            reason: { kind: "request_rejected", maxOutputTokensLimit: 4096, status: 400 },
            retryable: false,
          });
        }
        return req.maxOutputTokens;
      }),
    );
    expect(capAttempts).toBe(2);
    expect(cap).toBe(4096);
  });

  it("handles all three finishReason=length empty-response branches and caps consecutive length retries at 1", async () => {
    const truncatedAttempts: HarnessRequest[] = [];
    const truncatedErr = new EmptyModelResponseError({
      finishReason: "length",
      truncatedToolNames: ["write_file"],
    });
    expect(truncatedErr.message).toContain("output length limit while streaming write_file");
    const wrappedTruncated = createModelCallError({
      cause: truncatedErr,
      message: truncatedErr.message,
      reason: { finishReason: "length", kind: "empty_response" },
      retryable: true,
    });
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => {
          truncatedAttempts.push(req);
          throw wrappedTruncated;
        }),
      ),
    ).rejects.toBe(wrappedTruncated);
    expect(truncatedAttempts).toHaveLength(2);
    expect(truncatedAttempts[1]?.reasoning).toBe("low");
    const truncatedNudge = String(truncatedAttempts[1]?.messages.at(-1)?.content);
    expect(truncatedNudge).toContain("write_file");
    expect(truncatedNudge).toContain("single-step output length limit");
    expect(truncatedNudge).toContain("smaller modular files");

    const hiddenAttempts: HarnessRequest[] = [];
    const hiddenErr = new EmptyModelResponseError({ finishReason: "length" });
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async (req) => {
          hiddenAttempts.push(req);
          throw hiddenErr;
        }),
      ),
    ).rejects.toBe(hiddenErr);
    expect(hiddenAttempts).toHaveLength(2);
    expect(hiddenAttempts[1]?.reasoning).toBe("low");
    const hiddenNudge = String(hiddenAttempts[1]?.messages.at(-1)?.content);
    expect(hiddenNudge).toContain("single-step output length limit before emitting a tool call");

    let nonLengthAttempts = 0;
    const nonLengthErr = new EmptyModelResponseError({ finishReason: "stop" });
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(DEFAULT_STACK, makeTurnCallCtx(), async () => {
          nonLengthAttempts += 1;
          throw nonLengthErr;
        }),
      ),
    ).rejects.toBe(nonLengthErr);
    expect(nonLengthAttempts).toBe(4);
  });
});
