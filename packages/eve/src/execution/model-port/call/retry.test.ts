import "#hosts/register-eve-host.js";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";

import { runCallStage, stackOf } from "#definitions/harness/stack.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import type { HarnessCallContext, HarnessCallOverrides } from "#shared/harness-definition.js";
import { sleep } from "#shared/wait-with-signal.js";
import {
  EmptyModelResponseError,
  ModelStreamStalledError,
  toModelCallError as rawToModelCallError,
} from "./errors.js";
import { eveModelErrorsPort } from "./gateway-errors.js";

const toModelCallError = (error: unknown) => rawToModelCallError(error, eveModelErrorsPort);

vi.mock("#shared/wait-with-signal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#shared/wait-with-signal.js")>()),
  sleep: vi.fn(async () => {}),
}));

const session: HarnessCallContext = {
  compact: async () => false,
  getEstimatedInputTokens: async () => undefined,
  getTasks: async () => undefined,
  hasEmittedOutput: false,
  model: { id: "test" },
  purpose: "turn",
  request: { instructions: [], messages: [], tools: {} },
  rewriteHistory: () => {},
  sessionId: "session-alice",
  step: 0,
  turnId: "turn-1",
};
const stack = stackOf([{ harness: defaultCoreHarness, label: "eve" }]);
const busy = () => Object.assign(new Error("The provider is busy."), { isRetryable: true });
const inContext = <T>(fn: () => Promise<T>) => contextStorage.run(new ContextContainer(), fn);

describe("default retry call layer", () => {
  it("doesn't retry a dead session stream, even when its cause reads as transient", async () => {
    const dead = new SessionStreamWriteError(busy());
    const call = vi.fn(async () => {
      throw new Error("The model call failed.", { cause: dead });
    });

    await expect(inContext(() => runCallStage(stack, session, call))).rejects.toBe(dead);
    expect(call).toHaveBeenCalledOnce();
  });

  it("doesn't retry non-transient failures", async () => {
    const call = vi.fn(async () => {
      throw new Error("The request is malformed.");
    });

    await expect(inContext(() => runCallStage(stack, session, call))).rejects.toThrow("malformed");
    expect(call).toHaveBeenCalledOnce();
  });

  it("retries a gateway stream timeout only once", async () => {
    const call = vi.fn(async () => {
      throw new Error("Stream exceeded maximum duration before function timeout", {
        cause: { code: "gateway_stream_timeout", origin: "gateway" },
      });
    });

    await expect(inContext(() => runCallStage(stack, session, call))).rejects.toThrow(
      "maximum duration",
    );
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("caps ModelStreamStalledError retries at two attempts for raw and wrapped errors", async () => {
    const rawStall = () => new ModelStreamStalledError({ cause: new Error("first chunk timeout") });
    const rawCall = vi.fn(async () => {
      throw rawStall();
    });
    await expect(inContext(() => runCallStage(stack, session, rawCall))).rejects.toThrow(
      "stopped responding",
    );
    expect(rawCall).toHaveBeenCalledTimes(2);

    const wrappedCall = vi.fn(async () => {
      throw toModelCallError(rawStall());
    });
    await expect(inContext(() => runCallStage(stack, session, wrappedCall))).rejects.toThrow(
      "stopped responding",
    );
    expect(wrappedCall).toHaveBeenCalledTimes(2);
  });

  it("keeps the full retry budget for other transient failures", async () => {
    const call = vi.fn(async () => {
      throw busy();
    });

    await expect(inContext(() => runCallStage(stack, session, call))).rejects.toThrow("busy");
    expect(call).toHaveBeenCalledTimes(5);
  });

  it("exhausts the transient retry budget without disabling a tool rejected by an AI Gateway fallback", async () => {
    const providerAttempts = [
      { provider: "anthropic", statusCode: 503 },
      {
        error: "tool type 'web_search_20250305' is not supported",
        provider: "bedrock",
        statusCode: 400,
      },
    ];
    const error = toModelCallError(
      Object.assign(new Error("Bad Request"), {
        data: {
          providerMetadata: { gateway: { routing: { modelAttempts: [{ providerAttempts }] } } },
        },
        name: "AI_APICallError",
        statusCode: 400,
      }),
    );
    const tools = {
      web_search: {
        description: "Search the web.",
        name: "web_search",
        visibility: "direct" as const,
      },
    };
    const ctx = { ...session, request: { ...session.request, tools } };
    const menus: HarnessCallOverrides["tools"][] = [];

    await expect(
      inContext(() =>
        runCallStage(stack, ctx, async (request) => {
          menus.push(request.tools);
          throw error;
        }),
      ),
    ).rejects.toBe(error);
    expect(menus).toEqual([tools, tools, tools, tools, tools]);
  });

  it("logs only allowlisted retry diagnostics without retaining private request payloads", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const providerAttempts = [
      { provider: "anthropic", statusCode: 503 },
      {
        error: "Invalid encrypted_content in search_result block",
        provider: "vertexAnthropic",
        statusCode: 400,
      },
    ];
    const secret = "PRIVATE_USER_PROMPT_SECRET_98765";
    const upstream = Object.assign(new Error("Bad Request with secret context"), {
      data: {
        providerMetadata: { gateway: { routing: { modelAttempts: [{ providerAttempts }] } } },
      },
      name: "AI_APICallError",
      requestBodyValues: { messages: [{ content: secret, role: "user" }] },
      statusCode: 400,
    });
    const error = toModelCallError(new Error("Gateway fallback rejected", { cause: upstream }));

    try {
      await expect(
        inContext(() =>
          runCallStage(stack, session, async () => {
            throw error;
          }),
        ),
      ).rejects.toBe(error);

      expect(warn).toHaveBeenCalled();
      const serialized = warn.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(serialized).toContain("model call failed transiently");
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("requestBodyValues");
      expect(serialized).not.toContain("Invalid encrypted_content");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps an empty-response nudge when the nudged attempt gets a transient 503", async () => {
    const requests: HarnessCallOverrides[] = [];
    await inContext(() =>
      runCallStage(stack, session, async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new EmptyModelResponseError({
            finishReason: "length",
            reasoningTail: "Check the report.",
          });
        }
        if (requests.length === 2) {
          throw Object.assign(busy(), { name: "AI_APICallError", statusCode: 503 });
        }
        return "The report is ready.";
      }),
    );
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({ instructions: [], messages: [], tools: {} });
    expect(requests[1]?.reasoning).toBe("low");
    expect(JSON.stringify(requests[1]?.messages)).toContain("Check the report.");
    expect(requests[2]).toEqual(requests[1]);
  });

  it("honors Retry-After headers on rate-limited responses", async () => {
    vi.mocked(sleep).mockClear();
    let attempts = 0;
    const call = vi.fn(async () => {
      if ((attempts += 1) === 1) {
        throw Object.assign(new Error("Too Many Requests"), {
          isRetryable: true,
          responseHeaders: { "retry-after": "7" },
          statusCode: 429,
        });
      }
      return "ok";
    });

    await expect(inContext(() => runCallStage(stack, session, call))).resolves.toBe("ok");
    expect(vi.mocked(sleep)).toHaveBeenCalledWith(7_000, undefined);
  });
});
