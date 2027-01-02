import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWorkflowHost } from "#hosts/workflow/runtime/workflow-runtime.js";

import { ContextContainer } from "#context/container.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import { SessionCallbackKey, SessionIdKey } from "#context/keys.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import {
  bindTurnCallerContext,
  NOT_PENDING_RETRY_DELAYS_MS,
  notifyCancelledTaskCallerStep,
  notifyTurnCallerStep,
  resolveInitialTurnCallerStep,
} from "#hosts/workflow/subagents/parent-notification.js";
import { SUBAGENT_ADAPTER } from "#hosts/workflow/subagents/adapter.js";
import { SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";
import { HookNotFoundError } from "@workflow/errors";
import { resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { requestPublicDestination } from "#execution/public-destination.js";

vi.mock("#execution/session/runtime-artifacts-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/runtime-artifacts-source.js")>()),
  resolveSessionAgentFromSource: vi.fn(),
}));

vi.mock("@workflow/core/runtime", () => ({
  resumeHook: vi.fn(),
}));

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn(),
}));

installWorkflowHost();

const resumeHookMock = vi.mocked(resumeHook);
const requestPublicDestinationMock = vi.mocked(requestPublicDestination);

const USAGE = { cacheReadTokens: 10, cacheWriteTokens: 5, inputTokens: 100, outputTokens: 50 };
const ZERO_USAGE = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 };

function createSerializedContext(
  adapterState: Record<string, unknown> = {},
): Record<string, unknown> {
  const source = { kind: "bundled" as const };
  const agent = createSessionAgent({
    adapters: {
      adaptersByKind: new Map([[SUBAGENT_ADAPTER_KIND, SUBAGENT_ADAPTER]]),
    } as never,
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => ({ activeStages: 0, layers: [], naked: false }),
    id: () => "test-agent",
    reference: () => ({ kind: "bundle", source }),
    revision: async () => "test",
    roster: () => undefined as never,
    sandbox: async () => undefined,
    settings: () => ({}),
    source,
  });
  vi.mocked(resolveSessionAgentFromSource).mockResolvedValue(agent);

  const ctx = new ContextContainer();
  ctx.set(SessionAgentKey, agent);
  ctx.set(SessionIdKey, "child-session");
  ctx.set(ChannelKey, {
    ...SUBAGENT_ADAPTER,
    state: {
      callId: "call-1",
      parentContinuationToken: "parent-tok",
      parentSessionId: "parent-session",
      subagentName: "research",
      ...adapterState,
    },
  });
  return serializeContext(ctx);
}

describe("turn caller notification", () => {
  beforeEach(() => {
    resumeHookMock.mockReset();
    resumeHookMock.mockResolvedValue(undefined as never);
    requestPublicDestinationMock.mockReset();
    requestPublicDestinationMock.mockResolvedValue(new Response(null, { status: 202 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is a no-op when the conversation has no turn caller", async () => {
    const serializedContext = { "eve.sessionId": "root-session" };
    const caller = await resolveInitialTurnCallerStep({ serializedContext });

    expect(caller).toBeUndefined();
    await expect(
      notifyTurnCallerStep({
        caller,
        lifecycle: "parked",
        sessionId: "root-session",
        settled: { output: "root answer" },
      }),
    ).resolves.toBeUndefined();

    expect(requestPublicDestinationMock).not.toHaveBeenCalled();
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("restores the caller from a local adapter with an opaque reply hook", async () => {
    const caller = await resolveInitialTurnCallerStep({
      serializedContext: createSerializedContext({
        parentContinuationToken: "invocation-reply-hook",
      }),
    });

    expect(caller).toEqual({
      callId: "call-1",
      replyTo: { kind: "hook", token: "invocation-reply-hook" },
      subagentName: "research",
    });
  });

  it("propagates replyId from initial adapter state through settled and cancelled notifications", async () => {
    const caller = await resolveInitialTurnCallerStep({
      serializedContext: createSerializedContext({ replyId: "0" }),
    });
    expect(caller).toEqual({
      callId: "call-1",
      replyId: "0",
      replyTo: { kind: "hook", token: "parent-tok" },
      subagentName: "research",
    });

    await notifyTurnCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-session",
      settled: { output: "answer" },
    });
    expect(resumeHookMock).toHaveBeenLastCalledWith("parent-tok", {
      kind: "runtime-action-result",
      results: [expect.objectContaining({ callId: "call-1", replyId: "0" })],
    });

    await notifyCancelledTaskCallerStep({
      caller: caller!,
      sessionId: "child-session",
    });
    expect(resumeHookMock).toHaveBeenLastCalledWith("parent-tok", {
      kind: "runtime-action-result",
      results: [expect.objectContaining({ callId: "call-1", replyId: "0" })],
    });
  });

  it("uses the adapter state for the child's first settled turn", async () => {
    const serializedContext = createSerializedContext();
    const caller = await resolveInitialTurnCallerStep({ serializedContext });
    await notifyTurnCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-session",
      settled: { output: "first answer", usage: USAGE },
    });

    expect(resumeHookMock).toHaveBeenCalledWith("parent-tok", {
      kind: "runtime-action-result",
      results: [
        {
          callId: "call-1",
          kind: "subagent-result",
          origin: "child",
          outcome: {
            kind: "parked",
            result: { kind: "succeeded", output: "first answer" },
            usageDelta: USAGE,
          },
          output: "first answer",
          subagentName: "research",
          usage: USAGE,
        },
      ],
    });
  });

  it("notifies the caller of a continued turn with a zero usage delta", async () => {
    await notifyTurnCallerStep({
      caller: {
        callId: "call-2",
        replyTo: { kind: "hook", token: "parent-turn-2" },
        subagentName: "research",
      },
      lifecycle: "parked",
      sessionId: "child-session",
      settled: { output: "follow-up answer" },
    });

    expect(resumeHookMock).toHaveBeenCalledExactlyOnceWith("parent-turn-2", {
      kind: "runtime-action-result",
      results: [
        {
          callId: "call-2",
          kind: "subagent-result",
          origin: "child",
          outcome: {
            kind: "parked",
            result: { kind: "succeeded", output: "follow-up answer" },
            usageDelta: ZERO_USAGE,
          },
          output: "follow-up answer",
          subagentName: "research",
        },
      ],
    });
  });

  it("reports a parked failure as a parked outcome carrying the usage delta", async () => {
    await notifyTurnCallerStep({
      caller: {
        callId: "call-2",
        replyTo: { kind: "hook", token: "parent-turn-2" },
        subagentName: "research",
      },
      lifecycle: "parked",
      sessionId: "child-session",
      settled: {
        isError: true,
        output: "The agent could not produce a result matching the requested schema.",
        usage: USAGE,
      },
    });

    const error = {
      code: "SUBAGENT_EXECUTION_FAILED",
      message: "The agent could not produce a result matching the requested schema.",
    };
    expect(resumeHookMock).toHaveBeenCalledWith("parent-turn-2", {
      kind: "runtime-action-result",
      results: [
        {
          callId: "call-2",
          isError: true,
          kind: "subagent-result",
          origin: "child",
          outcome: {
            kind: "parked",
            result: { error, kind: "failed" },
            usageDelta: USAGE,
          },
          output: error,
          subagentName: "research",
        },
      ],
    });
  });

  it("marks a crash-path notification terminal", async () => {
    await notifyTurnCallerStep({
      caller: {
        callId: "call-3",
        replyTo: { kind: "hook", token: "parent-turn-3" },
        subagentName: "research",
      },
      lifecycle: "terminal",
      sessionId: "child-session",
      settled: { isError: true, output: new Error("session owner crashed") },
    });

    const error = { code: "SUBAGENT_EXECUTION_FAILED", message: "session owner crashed" };
    expect(resumeHookMock).toHaveBeenCalledWith("parent-turn-3", {
      kind: "runtime-action-result",
      results: [
        {
          callId: "call-3",
          isError: true,
          kind: "subagent-result",
          origin: "child",
          outcome: {
            kind: "terminal",
            result: { error, kind: "failed" },
            usageDelta: ZERO_USAGE,
          },
          output: error,
          subagentName: "research",
        },
      ],
    });
  });

  it("posts a settled turn with its outcome to the remote callback", async () => {
    const serializedContext = {
      "eve.sessionCallback": {
        callId: "call-remote",
        subagentName: "remote",
        token: "parent-turn",
        url: "https://caller.example/eve/v1/callback/parent-turn",
      },
      "eve.sessionId": "remote-session",
    };
    const caller = await resolveInitialTurnCallerStep({ serializedContext });
    await notifyTurnCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "remote-session",
      settled: { output: "remote answer" },
    });

    expect(requestPublicDestinationMock).toHaveBeenCalledWith(
      new URL("https://caller.example/eve/v1/callback/parent-turn"),
      expect.any(Object),
      expect.objectContaining({ method: "POST" }),
    );
    const body: unknown = JSON.parse(
      (requestPublicDestinationMock.mock.calls[0]![2] as { body: string }).body,
    );
    expect(body).toEqual({
      callId: "call-remote",
      kind: "turn.completed",
      outcome: {
        kind: "parked",
        result: { kind: "succeeded", output: "remote answer" },
        usageDelta: ZERO_USAGE,
      },
      output: "remote answer",
      sessionId: "remote-session",
      subagentName: "remote",
    });
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("posts a failed turn with its outcome to a remote callback", async () => {
    await notifyTurnCallerStep({
      caller: {
        callId: "call-remote",
        replyTo: {
          kind: "callback",
          token: "parent-turn",
          url: "https://caller.example/eve/v1/callback/parent-turn",
        },
        subagentName: "remote",
      },
      lifecycle: "terminal",
      sessionId: "remote-session",
      settled: { isError: true, output: new Error("remote failed"), usage: USAGE },
    });

    const body: unknown = JSON.parse(
      (requestPublicDestinationMock.mock.calls[0]![2] as { body: string }).body,
    );
    expect(body).toEqual({
      callId: "call-remote",
      error: {
        code: "SUBAGENT_EXECUTION_FAILED",
        message: "remote failed",
      },
      kind: "turn.failed",
      outcome: {
        kind: "terminal",
        result: {
          error: { code: "SUBAGENT_EXECUTION_FAILED", message: "remote failed" },
          kind: "failed",
        },
        usageDelta: USAGE,
      },
      sessionId: "remote-session",
      subagentName: "remote",
    });
  });

  describe("a remote caller that reports nothing pending", () => {
    const remoteCaller = () =>
      resolveInitialTurnCallerStep({
        serializedContext: {
          "eve.sessionCallback": {
            callId: "call-remote",
            subagentName: "remote",
            token: "parent-turn",
            url: "https://caller.example/eve/v1/callback/parent-turn",
          },
          "eve.sessionId": "remote-session",
        },
      });
    const notPending = () =>
      Response.json(
        { code: "CALLBACK_NOT_PENDING", error: "Session callback not pending.", ok: false },
        { status: 404 },
      );
    const notify = async () =>
      notifyTurnCallerStep({
        caller: await remoteCaller(),
        lifecycle: "parked",
        sessionId: "remote-session",
        settled: { output: "remote answer" },
      });

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("delivers the result once the caller registers the reply it sent", async () => {
      requestPublicDestinationMock
        .mockResolvedValueOnce(notPending())
        .mockResolvedValueOnce(notPending())
        .mockResolvedValueOnce(new Response(null, { status: 202 }));
      const notified = notify();
      await vi.runAllTimersAsync();
      await expect(notified).resolves.toBeUndefined();
      expect(requestPublicDestinationMock).toHaveBeenCalledTimes(3);
    });

    it("leaves the session alive when the caller already took the result or stopped waiting", async () => {
      requestPublicDestinationMock.mockImplementation(async () => notPending());
      const notified = notify();
      await vi.runAllTimersAsync();
      await expect(notified).resolves.toBeUndefined();
      expect(requestPublicDestinationMock).toHaveBeenCalledTimes(
        NOT_PENDING_RETRY_DELAYS_MS.length + 1,
      );
    });

    it("also reads an earlier protocol's not-pending answer, which names no code", async () => {
      requestPublicDestinationMock.mockImplementation(async () =>
        Response.json({ error: "Session callback not pending.", ok: false }, { status: 404 }),
      );
      const notified = notify();
      await vi.runAllTimersAsync();
      await expect(notified).resolves.toBeUndefined();
    });

    it("still fails a callback that can't be delivered, so its step retries", async () => {
      for (const response of [
        new Response("Not Found", { status: 404 }),
        new Response(null, { status: 503 }),
      ]) {
        requestPublicDestinationMock.mockReset();
        requestPublicDestinationMock.mockResolvedValue(response);
        await expect(notify()).rejects.toThrow(/Turn callback failed with HTTP (404|503)/);
        expect(requestPublicDestinationMock).toHaveBeenCalledTimes(1);
      }
    });
  });

  it("warns and returns when the caller hook no longer exists", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    resumeHookMock.mockRejectedValue(new HookNotFoundError("parent-tok"));

    try {
      await expect(
        notifyTurnCallerStep({
          caller: {
            callId: "call-1",
            replyTo: { kind: "hook", token: "parent-tok" },
            subagentName: "research",
          },
          lifecycle: "parked",
          sessionId: "child-session",
          settled: { output: "late answer" },
        }),
      ).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(
        "[eve:execution.delegated-parent-notification] turn caller hook no longer exists",
        expect.objectContaining({
          callId: "call-1",
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("parent-tok");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("turn caller binding", () => {
  it("rebinds local adapter forwarding to a continuation caller", () => {
    expect(
      bindTurnCallerContext(
        {
          callId: "call-new",
          replyId: "1",
          replyTo: { kind: "hook", token: "turn-new" },
          subagentName: "research",
        },
        {
          [ChannelKey.name]: {
            kind: SUBAGENT_ADAPTER_KIND,
            state: {
              callId: "call-old",
              parentContinuationToken: "turn-old",
              parentSessionId: "parent",
              replyId: "0",
              subagentName: "research",
            },
          },
        },
      ),
    ).toEqual({
      [ChannelKey.name]: {
        kind: SUBAGENT_ADAPTER_KIND,
        state: {
          callId: "call-new",
          parentContinuationToken: "turn-new",
          parentSessionId: "parent",
          replyId: "1",
          subagentName: "research",
        },
      },
    });
  });

  it("clears a previous replyId when rebinding to a caller without one", () => {
    expect(
      bindTurnCallerContext(
        {
          callId: "call-new",
          replyTo: { kind: "hook", token: "turn-new" },
          subagentName: "research",
        },
        {
          [ChannelKey.name]: {
            kind: SUBAGENT_ADAPTER_KIND,
            state: {
              callId: "call-old",
              parentContinuationToken: "turn-old",
              parentSessionId: "parent",
              replyId: "0",
              subagentName: "research",
            },
          },
        },
      ),
    ).toEqual({
      [ChannelKey.name]: {
        kind: SUBAGENT_ADAPTER_KIND,
        state: {
          callId: "call-new",
          parentContinuationToken: "turn-new",
          parentSessionId: "parent",
          subagentName: "research",
        },
      },
    });
  });

  it("rebinds remote callback forwarding to a continuation caller", () => {
    expect(
      bindTurnCallerContext(
        {
          callId: "call-new",
          replyTo: {
            kind: "callback",
            token: "turn-new",
            url: "https://parent.example/eve/v1/callback/turn-new",
          },
          subagentName: "research",
        },
        {},
      ),
    ).toEqual({
      [SessionCallbackKey.name]: {
        callId: "call-new",
        subagentName: "research",
        token: "turn-new",
        url: "https://parent.example/eve/v1/callback/turn-new",
      },
    });
  });

  it("carries byModel inside outcome.usageDelta for remote success, failure, and cancellation callbacks", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    requestPublicDestinationMock.mockImplementation(async (_url, _opts, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });

    const caller = {
      callId: "call-skew",
      replyTo: {
        kind: "callback" as const,
        token: "remote-token",
        url: "https://parent.example/eve/v1/callback/remote-token",
      },
      subagentName: "research",
    };
    const byModel = { "deepseek/deepseek-v4.1-flash": USAGE };
    const attributed = { ...USAGE, byModel };

    await notifyTurnCallerStep({
      caller,
      lifecycle: "terminal",
      sessionId: "child-session",
      settled: { output: "ok", usage: attributed },
    });
    await notifyTurnCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-session",
      settled: { isError: true, output: "boom", usage: attributed },
    });
    await notifyCancelledTaskCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-session",
      usage: attributed,
    });

    expect(sentBodies).toHaveLength(3);
    for (const body of sentBodies) {
      expect("usageByModel" in body).toBe(false);
      const outcome = body.outcome as {
        readonly kind: string;
        readonly result: { readonly kind: string };
        readonly usageDelta: { readonly byModel?: unknown };
      };
      expect(Object.keys(outcome).sort()).toEqual(["kind", "result", "usageDelta"]);
      expect(outcome.usageDelta.byModel).toEqual(byModel);
    }
    expect(
      (sentBodies[0]!.outcome as { readonly result: { readonly kind: string } }).result.kind,
    ).toBe("succeeded");
    expect(
      (sentBodies[1]!.outcome as { readonly result: { readonly kind: string } }).result.kind,
    ).toBe("failed");
    expect(
      (sentBodies[2]!.outcome as { readonly result: { readonly kind: string } }).result.kind,
    ).toBe("cancelled");
  });

  it("omits an invalid optional byModel before posting a valid remote callback", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    requestPublicDestinationMock.mockImplementation(async (_url, _opts, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });

    await notifyTurnCallerStep({
      caller: {
        callId: "call-omit-invalid",
        replyTo: {
          kind: "callback",
          token: "eve:reply:v1:parent-hook",
          url: "https://parent.example.com/eve/v1/callback/eve%3Areply%3Av1%3Aparent-hook",
        },
        subagentName: "worker",
      },
      lifecycle: "terminal",
      sessionId: "child-session",
      settled: {
        output: "ok",
        usage: {
          ...USAGE,
          byModel: {
            "deepseek/deepseek-v4.1-flash": { ...USAGE, inputTokens: USAGE.inputTokens + 50 },
          },
        },
      },
    });

    expect(sentBodies).toHaveLength(1);
    const outcome = sentBodies[0]!.outcome as { readonly usageDelta: Record<string, unknown> };
    expect("byModel" in outcome.usageDelta).toBe(false);
    expect(sentBodies[0]!.output).toBe("ok");
  });
});
