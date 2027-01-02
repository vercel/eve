import { beforeEach, describe, expect, it, vi } from "vitest";

const resumeRunnableHook = vi.hoisted(() => vi.fn());
const requestPublicDestination = vi.hoisted(() => vi.fn());
vi.mock("#hosts/workflow/session-inbox/owner.js", () => ({ resumeRunnableHook }));
vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination,
}));

import { recordRemoteReplySecret } from "#hosts/workflow/runtime/child-binding.js";
import { registerInProcessRun } from "#execution/hosts.js";
import { handleSessionCallbackRequest } from "#hosts/workflow/subagents/callback-route.js";
import {
  notifyCancelledTaskCallerStep,
  notifyTurnCallerStep,
} from "#hosts/workflow/subagents/parent-notification.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

const position = { sequence: 1, stepIndex: 0, turnId: "child-turn" };

const REPLY = "eve:reply:v1:parent-hook";

const UNMARKED = `https://parent.example.com/eve/v1/callback/${encodeURIComponent(REPLY)}`;
const AGREED = `${UNMARKED}?eveRemoteProtocol=2`;

function post(body: unknown, url = AGREED, token = REPLY) {
  return handleSessionCallbackRequest(
    new Request(url, {
      body: JSON.stringify(body),
      method: "POST",
    }),
    { params: { token }, requestIp: null, waitUntil: () => {} },
  );
}

const approvalRequest = {
  callId: "delegate",
  childContinuationToken: "child-hook",
  childSessionId: "child-session",
  inputSource: "session",
  kind: "subagent-input-request",
  subagentName: "deployer",
  event: {
    ...position,
    requests: [
      {
        action: { callId: "deploy-call", input: {}, kind: "tool-call", toolName: "deploy" },
        kind: "tool-approval",
        prompt: "Deploy?",
        requestId: "approval-1",
      },
    ],
  },
};

describe("handleSessionCallbackRequest from a protocol 2 child", () => {
  beforeEach(() => {
    resumeRunnableHook.mockReset();
    resumeRunnableHook.mockResolvedValue(undefined);
  });

  it("resumes the pending call with the request read as a v27 relay", async () => {
    const response = await post(approvalRequest);
    expect(response.status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenCalledWith(
      REPLY,
      expect.objectContaining({
        callId: "delegate",
        events: [
          expect.objectContaining({
            data: expect.objectContaining({ interactionId: "approval-1" }),
            type: "interaction.opened",
          }),
        ],
        kind: "subagent-interaction",
        route: { childContinuationToken: "child-hook", inputSource: "session" },
      }),
    );
  });

  it("resumes the call with how the child resolved its approval", async () => {
    const response = await post({
      callId: "delegate",
      childSessionId: "child-session",
      event: {
        data: {
          ...position,
          resolutions: [{ kind: "tool-approval", outcome: "approved", requestId: "approval-1" }],
        },
        type: "input.resolved",
      },
      kind: "subagent-authorization-event",
      subagentName: "deployer",
    });
    expect(response.status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenCalledWith(REPLY, {
      callId: "delegate",
      childSessionId: "child-session",
      events: [
        {
          data: { interactionId: "approval-1", outcome: "accepted" },
          type: "interaction.settled",
        },
      ],
      kind: "subagent-interaction",
      subagentName: "deployer",
    });
  });

  it("acknowledges an approval's own settlement without waking the call", async () => {
    const response = await post({
      callId: "delegate",
      childSessionId: "child-session",
      event: {
        data: {
          ...position,
          outcome: "approved",
          requestId: "approval-1",
          responderPrincipalId: "alice",
        },
        type: "approval.settled",
      },
      kind: "subagent-authorization-event",
      subagentName: "deployer",
    });
    expect(response.status).toBe(202);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("refuses a malformed protocol 2 callback", async () => {
    const response = await post({ ...approvalRequest, event: { ...position, requests: [] } });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid session input callback.",
      ok: false,
    });
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("passes a protocol 2 callback as is to a parent run from before v27", async () => {
    const nested = {
      ...approvalRequest,
      remote: {
        name: "grandchild",
        sessionId: "grandchild-session",
        url: "https://grandchild.example.com",
      },
    };
    const response = await post(nested, UNMARKED);
    expect(response.status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenCalledWith(REPLY, nested);

    resumeRunnableHook.mockClear();
    const approved = {
      callId: "delegate",
      childSessionId: "child-session",
      event: {
        data: {
          ...position,
          outcome: "approved",
          requestId: "approval-1",
          responderPrincipalId: "alice",
        },
        type: "approval.settled",
      },
      kind: "subagent-authorization-event",
      subagentName: "deployer",
    };
    await post(approved, UNMARKED);
    expect(resumeRunnableHook).toHaveBeenCalledWith(REPLY, approved);
  });

  it("refuses protocol 2 input on a URL that agreed to another protocol", async () => {
    const response = await post(approvalRequest, `${UNMARKED}?eveRemoteProtocol=3`);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Unsupported callback kind.",
      ok: false,
    });
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("refuses a malformed protocol 2 callback to a parent run from before v27", async () => {
    const response = await post(
      { ...approvalRequest, event: { ...position, requests: [] } },
      UNMARKED,
    );
    expect(response.status).toBe(400);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("still refuses protocol 1 task callbacks, which it doesn't translate", async () => {
    const response = await post({ ...approvalRequest, kind: "task.input-requested" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Unsupported callback kind.",
      ok: false,
    });
  });

  it.each([
    ["a hook authored code named", "order:1042"],
    ["a session's inbox", "eve:inbox:v1:eve:session:wrun_1:inbox"],
  ])("answers not pending for %s, without reading the request or resuming it", async (_, token) => {
    const request = new Request(AGREED, { body: JSON.stringify(approvalRequest), method: "POST" });
    const response = await handleSessionCallbackRequest(request, {
      params: { token },
      requestIp: null,
      waitUntil: () => {},
    });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ code: "CALLBACK_NOT_PENDING" });
    expect(request.bodyUsed).toBe(false);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("answers 404 when the call is no longer pending", async () => {
    resumeRunnableHook.mockRejectedValue(new Error("hook not found"));
    const response = await post(approvalRequest);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      code: "CALLBACK_NOT_PENDING",
      error: "Session callback not pending.",
      ok: false,
    });
  });

  it("routes direct session callback tokens with colon-containing parentSessionIds and enforces bound callId", async () => {
    const parentSessionId = "http:parent:1";
    const secret = "11111111-2222-4333-8444-555555555555";
    const token = `eve:reply:v1:session:${parentSessionId}:${secret}`;
    const unregister = registerInProcessRun(parentSessionId, () => ({
      attributes: {},
      createdAt: new Date(),
      runId: parentSessionId,
      status: "running",
    }));
    try {
      await recordRemoteReplySecret(parentSessionId, secret, {
        callId: "call-owned",
        childSessionId: "child-owned",
        name: "remote-helper",
      });

      const outcome = {
        kind: "parked",
        result: { kind: "succeeded", output: "ok" },
        usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1 },
      };
      const forged = await post(
        {
          callId: "call-sibling",
          kind: "turn.completed",
          outcome,
          output: "forged",
          subagentName: "remote-helper",
        },
        UNMARKED,
        token,
      );
      expect(forged.status).toBe(404);
      expect(resumeRunnableHook).not.toHaveBeenCalled();

      const valid = await post(
        {
          callId: "call-owned",
          kind: "turn.completed",
          outcome,
          output: "real",
          subagentName: "remote-helper",
        },
        UNMARKED,
        token,
      );
      expect(valid.status).toBe(202);
      expect(resumeRunnableHook).toHaveBeenCalledWith(
        sessionInboxHookToken(sessionCommandHookToken(parentSessionId)),
        expect.objectContaining({
          kind: "runtime-action-result",
          results: [expect.objectContaining({ callId: "call-owned", output: "real" })],
        }),
      );
    } finally {
      unregister();
    }
  });

  it("reads top-level usageByModel beside strict outcome, preserves wire skew backcompat, and validates totals", async () => {
    const flash = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0005,
      inputTokens: 500,
      outputTokens: 100,
    };
    const pro = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0009,
      inputTokens: 700,
      outputTokens: 150,
    };
    const usageByModel = { "deepseek/deepseek-v4.1-flash": flash };

    const withBreakdown = await post({
      callId: "call-with-models",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "ok" },
        usageDelta: { ...flash, byModel: usageByModel },
      },
      output: "ok",
      subagentName: "reader",
    });
    expect(withBreakdown.status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenLastCalledWith(
      REPLY,
      expect.objectContaining({
        kind: "runtime-action-result",
        results: [
          expect.objectContaining({
            callId: "call-with-models",
            outcome: expect.objectContaining({
              usageDelta: { ...flash, byModel: usageByModel },
            }),
            usage: { ...flash, byModel: usageByModel },
          }),
        ],
      }),
    );

    const extraOutcomeKey = await post({
      callId: "call-nested",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "ok" },
        usageByModel,
        usageDelta: flash,
      },
      output: "ok",
      subagentName: "reader",
    });
    expect(extraOutcomeKey.status).toBe(400);

    const legacyFlat = await post({
      callId: "call-legacy",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "legacy-ok" },
        usageDelta: {
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.0014,
          inputTokens: 1200,
          outputTokens: 250,
        },
      },
      output: "legacy-ok",
      subagentName: "reader",
    });
    expect(legacyFlat.status).toBe(202);
    const legacyCall = resumeRunnableHook.mock.calls.at(-1)?.[1] as {
      readonly results: readonly { readonly usage?: Record<string, unknown> }[];
    };
    expect("byModel" in (legacyCall.results[0]?.usage ?? {})).toBe(false);
    expect(legacyCall.results[0]?.usage).toEqual({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0014,
      inputTokens: 1200,
      outputTokens: 250,
    });

    const excessive = await post({
      callId: "call-excessive",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "ok" },
        usageDelta: {
          ...flash,
          byModel: {
            "deepseek/deepseek-v4-pro": pro,
            "deepseek/deepseek-v4.1-flash": flash,
          },
        },
      },
      output: "ok",
      subagentName: "reader",
    });
    expect(excessive.status).toBe(400);

    const floatValid = await post({
      callId: "call-float",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "ok" },
        usageDelta: {
          byModel: {
            "model/a": {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.0001 + 0.0003,
              inputTokens: 200,
              outputTokens: 20,
            },
            "model/b": {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.0002,
              inputTokens: 100,
              outputTokens: 10,
            },
          },
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.0006,
          inputTokens: 300,
          outputTokens: 30,
        },
      },
      output: "ok",
      subagentName: "reader",
    });
    expect(floatValid.status).toBe(202);

    const pollutedBody = JSON.parse(
      JSON.stringify({
        callId: "call-polluted",
        kind: "turn.completed",
        outcome: {
          kind: "terminal",
          result: { kind: "succeeded", output: "ok" },
          usageDelta: flash,
        },
        output: "ok",
        subagentName: "reader",
      }),
    );
    pollutedBody.outcome.usageDelta.byModel = JSON.parse(`{"__proto__":${JSON.stringify(flash)}}`);
    const polluted = await post(pollutedBody);
    expect(polluted.status).toBe(400);

    let aggCost = 0;
    let modelACost = 0;
    let modelBCost = 0;
    let checkpointAgg = 0;
    let checkpointA = 0;
    let checkpointB = 0;
    for (let i = 0; i < 1000; i += 1) {
      aggCost += 0.1;
      if (i % 2 === 1) modelACost += 0.1;
      else modelBCost += 0.1;
      if (i === 99) {
        checkpointAgg = aggCost;
        checkpointA = modelACost;
        checkpointB = modelBCost;
      }
    }
    const longLivedValid = await post({
      callId: "call-long-lived-float",
      kind: "turn.completed",
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "ok" },
        usageDelta: {
          byModel: {
            A: {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: modelACost - checkpointA,
              inputTokens: 450_000,
              outputTokens: 45_000,
            },
            B: {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: modelBCost - checkpointB,
              inputTokens: 450_000,
              outputTokens: 45_000,
            },
          },
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: aggCost - checkpointAgg,
          inputTokens: 900_000,
          outputTokens: 90_000,
        },
      },
      output: "ok",
      subagentName: "reader",
    });
    expect(longLivedValid.status).toBe(202);

    requestPublicDestination.mockImplementation(
      async (url: string, _opts: unknown, init?: RequestInit) =>
        handleSessionCallbackRequest(
          new Request(url, { body: String(init?.body), method: "POST" }),
          { params: { token: REPLY }, requestIp: null, waitUntil: () => {} },
        ),
    );
    const attributedFlash = { ...flash, byModel: usageByModel };
    const caller = {
      callId: "call-roundtrip",
      replyTo: { kind: "callback" as const, token: REPLY, url: AGREED },
      subagentName: "reader",
    };
    await notifyTurnCallerStep({
      caller,
      lifecycle: "terminal",
      sessionId: "child-rt",
      settled: { output: "ok", usage: attributedFlash },
    });
    await notifyTurnCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-rt",
      settled: { isError: true, output: "boom", usage: attributedFlash },
    });
    await notifyCancelledTaskCallerStep({
      caller,
      lifecycle: "parked",
      sessionId: "child-rt",
      usage: attributedFlash,
    });
    const rtCalls = resumeRunnableHook.mock.calls.slice(-3);
    expect(rtCalls).toHaveLength(3);
    for (const [, payload] of rtCalls) {
      const results = (
        payload as {
          readonly results: readonly {
            readonly outcome?: { readonly usageDelta?: { readonly byModel?: unknown } };
          }[];
        }
      ).results;
      expect(results[0]?.outcome?.usageDelta?.byModel).toEqual(usageByModel);
    }
  });
});
