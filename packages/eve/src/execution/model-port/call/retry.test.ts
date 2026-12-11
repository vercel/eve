import "#runtime/register-eve-host.js";
import { describe, expect, it, vi } from "vitest";

import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";

import { runCallStage, stackOf } from "#definitions/harness/stack.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import type { HarnessCallRequest, InternalHarnessCallContext } from "#shared/harness-definition.js";
import { sleep } from "#shared/wait-with-signal.js";
import { EmptyModelResponseError } from "./errors.js";

import { ALLOW_RETRY, STOP_RETRY } from "./retry.js";

vi.mock("#shared/wait-with-signal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#shared/wait-with-signal.js")>()),
  sleep: vi.fn(async () => {}),
}));

const session: InternalHarnessCallContext = {
  attemptedMaxOutputTokens: () => undefined,
  canCompactOverflow: () => false,
  modelId: "test",
  purpose: "turn",
  request: {},
  requestOverflowCompaction: () => {},
  rewriteHistory: () => {},
  sessionId: "session-alice",
  turnId: "turn-1",
};
const stack = stackOf([{ harness: defaultEveHarness, label: "eve" }]);
const busy = () => Object.assign(new Error("The provider is busy."), { isRetryable: true });

describe("eve/retry", () => {
  it("doesn't retry a dead session stream, even when its cause reads as transient", async () => {
    const dead = new SessionStreamWriteError(busy());
    const call = vi.fn(async () => {
      throw new Error("The model call failed.", { cause: dead });
    });

    await expect(runCallStage(stack, session, call)).rejects.toBe(dead);
    expect(call).toHaveBeenCalledOnce();
  });

  it("doesn't retry a failure eve's policies stop, whatever another policy allows", async () => {
    const call = vi.fn(async () => {
      throw new Error("The request is malformed.");
    });

    await expect(
      runCallStage(stack, { ...session, retryPolicies: [() => ALLOW_RETRY] }, call),
    ).rejects.toThrow("malformed");
    expect(call).toHaveBeenCalledOnce();
  });

  it("stops retrying a transient failure when a policy stops it", async () => {
    const call = vi.fn(async () => {
      throw busy();
    });

    await expect(
      runCallStage(stack, { ...session, retryPolicies: [() => STOP_RETRY] }, call),
    ).rejects.toThrow("busy");
    expect(call).toHaveBeenCalledOnce();
  });

  it("retries a gateway stream timeout only once", async () => {
    const call = vi.fn(async () => {
      throw new Error("Stream exceeded maximum duration before function timeout", {
        cause: { code: "gateway_stream_timeout", origin: "gateway" },
      });
    });

    await expect(runCallStage(stack, session, call)).rejects.toThrow("maximum duration");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("keeps the full retry budget for other transient failures", async () => {
    const call = vi.fn(async () => {
      throw busy();
    });

    await expect(runCallStage(stack, session, call)).rejects.toThrow("busy");
    expect(call).toHaveBeenCalledTimes(5);
  });

  it("keeps an empty-response nudge when the nudged attempt gets a transient 503", async () => {
    const requests: HarnessCallRequest[] = [];
    await runCallStage(stack, session, async (request) => {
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
    });
    const nudge = expect.objectContaining({
      reasoning: "low",
      trailingUserNote: expect.stringContaining("Check the report."),
    });
    expect(requests).toEqual([{}, nudge, nudge]);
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

    await expect(runCallStage(stack, session, call)).resolves.toBe("ok");
    expect(vi.mocked(sleep)).toHaveBeenCalledWith(7_000, undefined);
  });
});
