import { describe, expect, it } from "vitest";
import type { EveMessage } from "#shared/eve-message.js";

import { ContextContainer, contextStorage } from "#context/container.js";
import { runCallStage, stackOf } from "#definitions/harness/stack.js";
import { EmptyModelResponseError } from "#execution/model-port/call/errors.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import {
  disabledProviderToolsState,
  maxOutputTokensState,
} from "#execution/model-port/default-policies.js";
import {
  defineHarness,
  type HarnessCallContext,
  type HarnessCallRequest,
} from "#shared/harness-definition.js";

function apiError(message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), {
    isRetryable: false,
    name: "AI_APICallError",
    statusCode: 400,
    ...extra,
  });
}

function makeCallCtx(overrides: Partial<HarnessCallContext> = {}): HarnessCallContext {
  return {
    attemptedMaxOutputTokens: () => 32_768,
    compact: async () => true,
    hasEmittedOutput: false,
    model: { id: "anthropic/claude-sonnet-4" },
    purpose: "turn",
    request: {},
    rewriteHistory: () => {},
    sessionId: "sess-policy",
    turnId: "turn-policy",
    ...overrides,
  };
}

const inContext = <T>(ctx: ContextContainer, fn: () => Promise<T>) => contextStorage.run(ctx, fn);

describe("policy-as-harness default model-call layers", () => {
  it("degradeImages strips inline images and rewrites turn history, and omits history rewrite during compaction", async () => {
    const imageMessages: EveMessage[] = [
      {
        content: [
          { text: "Look at this", type: "text" },
          { mediaType: "image/png", source: { data: "abc", kind: "base64" }, type: "file" },
        ],
        role: "user",
      },
    ];
    let rewritten: readonly EveMessage[] | undefined;
    let attempts = 0;
    const seenRequests: HarnessCallRequest[] = [];

    const turnResult = await inContext(new ContextContainer(), () =>
      runCallStage(
        stackOf([{ harness: defaultEveHarness, label: "eve" }]),
        makeCallCtx({
          purpose: "turn",
          request: { messages: imageMessages },
          rewriteHistory: (fn) => {
            rewritten = fn(imageMessages);
          },
        }),
        async (req) => {
          attempts += 1;
          seenRequests.push(req);
          if (attempts === 1) {
            throw apiError("Could not process image: image exceeds 5 MB maximum");
          }
          return "recovered";
        },
      ),
    );

    expect(turnResult).toBe("recovered");
    expect(attempts).toBe(2);
    expect(JSON.stringify(seenRequests[1]?.messages)).toContain("Omitted image");
    expect(JSON.stringify(rewritten)).toContain("Omitted image");

    let compactionRewritten = false;
    let compactionAttempts = 0;
    const compactionSeen: HarnessCallRequest[] = [];
    await inContext(new ContextContainer(), () =>
      runCallStage(
        stackOf([{ harness: defaultEveHarness, label: "eve" }]),
        makeCallCtx({
          purpose: "compaction",
          request: { messages: imageMessages },
          rewriteHistory: () => {
            compactionRewritten = true;
          },
        }),
        async (req) => {
          compactionAttempts += 1;
          compactionSeen.push(req);
          if (compactionAttempts === 1) {
            throw apiError("Could not process image: image exceeds 5 MB maximum");
          }
          return "compacted";
        },
      ),
    );
    expect(compactionAttempts).toBe(2);
    expect(compactionRewritten).toBe(false);
    expect(JSON.stringify(compactionSeen[1]?.messages)).toContain("Omitted image");
  });

  it("lets a user defineHarness({ call }) layer intercept image errors before defaultEveHarness", async () => {
    const custom = defineHarness({
      async call(ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (error instanceof Error && error.message.includes("image")) {
            return await below({
              instructions: [...(ctx.request.instructions ?? []), "custom-resized-image"],
            });
          }
          throw error;
        }
      },
    });
    const stack = stackOf([
      { harness: defaultEveHarness, label: "eve" },
      { harness: custom, label: "user" },
    ]);
    let calls = 0;
    let lastReq: HarnessCallRequest | undefined;

    const result = await inContext(new ContextContainer(), () =>
      runCallStage(stack, makeCallCtx(), async (req) => {
        calls += 1;
        lastReq = req;
        if (calls === 1) throw new Error("Could not process image: image exceeds 5 MB maximum");
        return "resized-ok";
      }),
    );

    expect(result).toBe("resized-ok");
    expect(calls).toBe(2);
    expect(lastReq?.instructions).toEqual(["custom-resized-image"]);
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
      { harness: defaultEveHarness, label: "eve" },
    ]);

    const seenModels: (string | undefined)[] = [];
    const recovered = await inContext(new ContextContainer(), () =>
      runCallStage(stack, makeCallCtx(), async (req) => {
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
            ...makeCallCtx(),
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

  it("maxOutputTokens lowers cap on rejection and persists it via defineState across calls", async () => {
    const ctx = new ContextContainer();
    const stack = stackOf([{ harness: defaultEveHarness, label: "eve" }]);
    let calls = 0;
    const seen: (number | null | undefined)[] = [];

    const result = await inContext(ctx, () =>
      runCallStage(stack, makeCallCtx({ attemptedMaxOutputTokens: () => 32_768 }), async (req) => {
        calls += 1;
        seen.push(req.maxOutputTokens);
        if (calls === 1) {
          throw apiError("max_tokens must be less than or equal to 8192");
        }
        return "ok";
      }),
    );

    expect(result).toBe("ok");
    expect(seen).toEqual([undefined, 8192]);
    expect(
      contextStorage.run(ctx, () => maxOutputTokensState.get())?.["anthropic/claude-sonnet-4"],
    ).toBe(8192);

    let nextCap: number | null | undefined;
    await inContext(ctx, () =>
      runCallStage(stack, makeCallCtx(), async (req) => {
        nextCap = req.maxOutputTokens;
        return "ok";
      }),
    );
    expect(nextCap).toBe(8192);
  });

  it("unsupportedProviderTools removes rejected tool and persists disabled tool per model via defineState", async () => {
    const ctx = new ContextContainer();
    const stack = stackOf([{ harness: defaultEveHarness, label: "eve" }]);
    let calls = 0;
    let lastReq: HarnessCallRequest | undefined;

    const result = await inContext(ctx, () =>
      runCallStage(stack, makeCallCtx(), async (req) => {
        calls += 1;
        lastReq = req;
        if (calls === 1) {
          const body = {
            error: {
              message:
                "Invalid value: 'web_search_call.action.sources'. Supported values are: 'reasoning.encrypted_content'.",
              param: "include",
            },
          };
          throw apiError(body.error.message, { data: body, responseBody: JSON.stringify(body) });
        }
        return "ok";
      }),
    );

    expect(result).toBe("ok");
    expect(calls).toBe(2);
    expect(lastReq?.disabledProviderTools?.has("web_search")).toBe(true);
    expect(lastReq?.instructions?.at(-1)).toContain("web_search");
    expect(
      contextStorage.run(ctx, () => disabledProviderToolsState.get())?.[
        "anthropic/claude-sonnet-4"
      ],
    ).toContain("web_search");
  });

  it("nudges reasoning-only length responses with low reasoning and the reasoning tail", async () => {
    let calls = 0;
    let lastReq: HarnessCallRequest | undefined;

    const result = await inContext(new ContextContainer(), () =>
      runCallStage(
        stackOf([{ harness: defaultEveHarness, label: "eve" }]),
        makeCallCtx(),
        async (req) => {
          calls += 1;
          lastReq = req;
          if (calls === 1) {
            throw new EmptyModelResponseError({
              finishReason: "length",
              reasoningTail: "almost there",
            });
          }
          return "done";
        },
      ),
    );

    expect(result).toBe("done");
    expect(calls).toBe(2);
    expect(lastReq?.reasoning).toBe("low");
    expect(JSON.stringify(lastReq?.messages)).toContain("almost there");
  });

  it("compactOnOverflow calls ctx.compact({ overflow: true }) once and retries, skipping if output was emitted", async () => {
    const compactCalls: ({ readonly overflow?: boolean } | undefined)[] = [];
    let calls = 0;

    const result = await inContext(new ContextContainer(), () =>
      runCallStage(
        stackOf([{ harness: defaultEveHarness, label: "eve" }]),
        makeCallCtx({
          compact: async (options) => {
            compactCalls.push(options);
            return true;
          },
        }),
        async () => {
          calls += 1;
          if (calls === 1) {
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
        runCallStage(
          stackOf([{ harness: defaultEveHarness, label: "eve" }]),
          makeCallCtx({ hasEmittedOutput: true }),
          async () => {
            throw overflowErr;
          },
        ),
      ),
    ).rejects.toBe(overflowErr);
  });

  it("caps empty-response nudges across a max-output-token recovery", async () => {
    const reasons: (string | undefined)[] = [];
    const caps: (number | null | undefined)[] = [];
    const empty = new EmptyModelResponseError();
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(
          stackOf([{ harness: defaultEveHarness, label: "eve" }]),
          makeCallCtx(),
          async (request) => {
            reasons.push(request.retryReason);
            caps.push(request.maxOutputTokens);
            if (caps.length === 4) throw apiError("max_tokens must be less than or equal to 8192");
            throw empty;
          },
        ),
      ),
    ).rejects.toBe(empty);
    expect(caps).toEqual([undefined, undefined, undefined, undefined, 8192]);
    expect(reasons).toEqual([
      undefined,
      "empty-response",
      "empty-response",
      "empty-response",
      "empty-response",
    ]);
  });

  it("does not remove provider tools when the empty-response nudge is rejected", async () => {
    const stack = stackOf([{ harness: defaultEveHarness, label: "eve" }]);
    const ctx = new ContextContainer();
    const body = {
      error: {
        message:
          "Invalid value: 'web_search_call.action.sources'. Supported values are: 'reasoning.encrypted_content'.",
        param: "include",
      },
    };
    const rejected = apiError(body.error.message, {
      data: body,
      responseBody: JSON.stringify(body),
    });
    let calls = 0;
    await expect(
      inContext(ctx, () =>
        runCallStage(stack, makeCallCtx(), async () => {
          if (calls++ === 0) throw new EmptyModelResponseError();
          throw rejected;
        }),
      ),
    ).rejects.toBe(rejected);
    expect(calls).toBe(2);
    expect(contextStorage.run(ctx, () => disabledProviderToolsState.get())).toBeUndefined();
  });

  it("drops all default recovery layers under extends: false", async () => {
    const stack = stackOf([
      { harness: defineHarness({ extends: false }), label: "user" },
      { harness: defaultEveHarness, label: "eve" },
    ]);
    const rejected = apiError("Could not process image: image exceeds 5 MB maximum");
    let calls = 0;
    await expect(
      inContext(new ContextContainer(), () =>
        runCallStage(stack, makeCallCtx(), async () => {
          calls += 1;
          throw rejected;
        }),
      ),
    ).rejects.toBe(rejected);
    expect(calls).toBe(1);
  });
});
