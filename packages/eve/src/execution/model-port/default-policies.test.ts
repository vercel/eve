import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";

import { ContextContainer } from "#context/container.js";
import { DisabledProviderToolsKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import { runCallStage, stackOf } from "#definitions/harness/stack.js";
import { EmptyModelResponseError } from "#execution/model-port/call/errors.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import {
  defineHarness,
  defineInternalHarness,
  type InternalHarnessCallContext,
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

function makeCallCtx(
  overrides: Partial<InternalHarnessCallContext> = {},
): InternalHarnessCallContext {
  return {
    attemptedMaxOutputTokens: () => 32_768,
    canCompactOverflow: () => true,
    modelId: "anthropic/claude-sonnet-4",
    purpose: "turn",
    request: {},
    requestOverflowCompaction: () => {},
    rewriteHistory: () => {},
    sessionId: "sess-policy",
    turnId: "turn-policy",
    ...overrides,
  };
}

describe("policy-as-harness default model-call layers", () => {
  it("degradeRejectedImages strips inline images and rewrites turn history, and omits history rewrite during compaction", async () => {
    const imageMessages: ModelMessage[] = [
      {
        content: [
          { text: "Look at this", type: "text" },
          { image: "abc", mediaType: "image/png", type: "image" },
        ],
        role: "user",
      },
    ];
    let rewritten: readonly ModelMessage[] | undefined;
    let attempts = 0;
    const seenRequests: HarnessCallRequest[] = [];

    const turnResult = await runCallStage(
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
    );

    expect(turnResult).toBe("recovered");
    expect(attempts).toBe(2);
    expect(seenRequests[1]?.strippedImages).toBe(true);
    expect(JSON.stringify(rewritten)).toContain("Omitted image");

    let compactionRewritten = false;
    let compactionAttempts = 0;
    await runCallStage(
      stackOf([{ harness: defaultEveHarness, label: "eve" }]),
      makeCallCtx({
        purpose: "compaction",
        request: { messages: imageMessages },
        rewriteHistory: () => {
          compactionRewritten = true;
        },
      }),
      async () => {
        compactionAttempts += 1;
        if (compactionAttempts === 1) {
          throw apiError("Could not process image: image exceeds 5 MB maximum");
        }
        return "compacted";
      },
    );
    expect(compactionAttempts).toBe(2);
    expect(compactionRewritten).toBe(false);
  });

  it("lets a user defineInternalHarness({ call }) layer intercept image errors before the default policy", async () => {
    const custom = defineInternalHarness({
      async call(_ctx, below) {
        try {
          return await below();
        } catch (error) {
          if (error instanceof Error && error.message.includes("image")) {
            return await below({ extraSystemNote: "custom-resized-image" });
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

    const result = await runCallStage(stack, makeCallCtx(), async (req) => {
      calls += 1;
      lastReq = req;
      if (calls === 1) throw new Error("Could not process image: image exceeds 5 MB maximum");
      return "resized-ok";
    });

    expect(result).toBe("resized-ok");
    expect(calls).toBe(2);
    expect(lastReq?.extraSystemNote).toBe("custom-resized-image");
    expect(lastReq?.strippedImages).toBeUndefined();
  });

  it("keeps a named replacement outside the recovery layers below its slot", async () => {
    const order: string[] = [];
    const stack = stackOf([
      {
        harness: defineInternalHarness({
          name: "eve/max-output-tokens",
          async call(_ctx, below) {
            order.push("begin replacement");
            try {
              return await below();
            } finally {
              order.push("end replacement");
            }
          },
        }),
        label: "user",
      },
      { harness: defaultEveHarness, label: "eve" },
    ]);
    await runCallStage(stack, makeCallCtx(), async ({ trailingUserNote }) => {
      order.push(trailingUserNote === undefined ? "empty attempt" : "nudged attempt");
      if (trailingUserNote === undefined) throw new EmptyModelResponseError();
      return "The report is ready.";
    });
    expect(order).toEqual([
      "begin replacement",
      "empty attempt",
      "nudged attempt",
      "end replacement",
    ]);
  });

  it("adjustMaxOutputTokens lowers cap on rejection and persists it in ContextContainer", async () => {
    const ctx = new ContextContainer();
    let calls = 0;
    const seen: (number | null | undefined)[] = [];

    const result = await runCallStage(
      stackOf([{ harness: defaultEveHarness, label: "eve" }]),
      makeCallCtx({ attemptedMaxOutputTokens: () => 32_768, store: ctx }),
      async (req) => {
        calls += 1;
        seen.push(req.maxOutputTokens);
        if (calls === 1) {
          throw apiError("max_tokens must be less than or equal to 8192");
        }
        return "ok";
      },
    );

    expect(result).toBe("ok");
    expect(seen).toEqual([undefined, 8192]);
    expect(ctx.get(ModelMaxOutputTokensKey)?.["anthropic/claude-sonnet-4"]).toBe(8192);
  });

  it("stripUnsupportedProviderTools removes rejected tool and persists disabled tool per model", async () => {
    const ctx = new ContextContainer();
    let calls = 0;
    let lastReq: HarnessCallRequest | undefined;

    const result = await runCallStage(
      stackOf([{ harness: defaultEveHarness, label: "eve" }]),
      makeCallCtx({ store: ctx }),
      async (req) => {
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
      },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(2);
    expect(lastReq?.disabledProviderTools?.has("web_search")).toBe(true);
    expect(ctx.get(DisabledProviderToolsKey)?.["anthropic/claude-sonnet-4"]).toContain(
      "web_search",
    );
  });

  it("nudges reasoning-only length responses with low reasoning and the reasoning tail", async () => {
    let calls = 0;
    let lastReq: HarnessCallRequest | undefined;

    const result = await runCallStage(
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
    );

    expect(result).toBe("done");
    expect(calls).toBe(2);
    expect(lastReq?.reasoning).toBe("low");
    expect(lastReq?.trailingUserNote).toContain("almost there");
  });

  it("compactOnOverflow requests overflow compaction once and retries", async () => {
    let compacted = 0;
    let calls = 0;

    const result = await runCallStage(
      stackOf([{ harness: defaultEveHarness, label: "eve" }]),
      makeCallCtx({
        requestOverflowCompaction: () => {
          compacted += 1;
        },
      }),
      async () => {
        calls += 1;
        if (calls === 1) {
          throw apiError("prompt is too long: 250000 tokens > 200000 maximum");
        }
        return "compacted-ok";
      },
    );

    expect(result).toBe("compacted-ok");
    expect(compacted).toBe(1);
    expect(calls).toBe(2);
  });

  it("caps empty-response nudges across a max-output-token recovery", async () => {
    const nudges: (string | undefined)[] = [];
    const caps: (number | null | undefined)[] = [];
    const empty = new EmptyModelResponseError();
    await expect(
      runCallStage(
        stackOf([{ harness: defaultEveHarness, label: "eve" }]),
        makeCallCtx(),
        async (request) => {
          nudges.push(request.trailingUserNote);
          caps.push(request.maxOutputTokens);
          if (caps.length === 4) throw apiError("max_tokens must be less than or equal to 8192");
          throw empty;
        },
      ),
    ).rejects.toBe(empty);
    expect(caps).toEqual([undefined, undefined, undefined, undefined, 8192]);
    expect(nudges.filter((nudge) => nudge !== undefined)).toHaveLength(3);
  });

  it("does not remove provider tools when the empty-response nudge is rejected", async () => {
    const stack = stackOf([{ harness: defaultEveHarness, label: "eve" }]);
    const store = new ContextContainer();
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
      runCallStage(stack, makeCallCtx({ store }), async () => {
        if (calls++ === 0) throw new EmptyModelResponseError();
        throw rejected;
      }),
    ).rejects.toBe(rejected);
    expect(calls).toBe(2);
    expect(store.get(DisabledProviderToolsKey)).toBeUndefined();
  });

  it('disables only image degradation with disable: ["eve/degrade-images"]', async () => {
    const stack = stackOf([
      { harness: defineHarness({ disable: ["eve/degrade-images"] }), label: "user" },
      { harness: defaultEveHarness, label: "eve" },
    ]);
    const requests: HarnessCallRequest[] = [];
    const rejected = apiError("Could not process image: image exceeds 5 MB maximum");
    await expect(
      runCallStage(stack, makeCallCtx(), async (request) => {
        requests.push(request);
        if (requests.length === 1) throw apiError("max_tokens must be less than or equal to 8192");
        throw rejected;
      }),
    ).rejects.toBe(rejected);
    expect(requests).toEqual([{}, { maxOutputTokens: 8192 }]);
  });
});
