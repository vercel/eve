import { beforeEach, describe, expect, it, vi } from "vitest";

const resumeRunnableHook = vi.hoisted(() => vi.fn());
vi.mock("#hosts/workflow/session-inbox/owner.js", () => ({ resumeRunnableHook }));

import { handleSessionCallbackRequest } from "#hosts/workflow/subagents/callback-route.js";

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
});

describe("handleSessionCallbackRequest input limits", () => {
  const maxBytes = 64 * 1024;
  const interaction = {
    callId: "delegate",
    childSessionId: "child-session",
    kind: "subagent-interaction",
    subagentName: "deployer",
    events: [],
  };
  const settled = {
    type: "interaction.settled",
    data: { interactionId: "approval-1", outcome: "accepted" },
  };

  function handle(request: Request) {
    return handleSessionCallbackRequest(request, {
      params: { token: REPLY },
      requestIp: null,
      waitUntil: () => {},
    });
  }

  beforeEach(() => {
    resumeRunnableHook.mockReset();
    resumeRunnableHook.mockResolvedValue(undefined);
  });

  it("rejects an oversized declared body without reading it", async () => {
    const request = new Request(UNMARKED, {
      body: "{}",
      headers: { "content-length": String(maxBytes + 1) },
      method: "POST",
    });
    const response = await handle(request);
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(request.bodyUsed).toBe(false);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it.each([undefined, "1"])(
    "bounds streamed bytes and cancels overflow with content-length %s",
    async (contentLength) => {
      const cancel = vi.fn();
      const chunk = new Uint8Array(16 * 1024).fill(32);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(chunk);
        },
        cancel,
      });
      const request = new Request(UNMARKED, {
        body,
        duplex: "half",
        headers: contentLength === undefined ? {} : { "content-length": contentLength },
        method: "POST",
      } as RequestInit);
      expect((await handle(request)).status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
      expect(resumeRunnableHook).not.toHaveBeenCalled();
    },
  );

  it("rejects the reported small-body error-amplification payload", async () => {
    const response = await post({
      kind: "subagent-interaction",
      events: Array.from({ length: 314_558 }, () => ({})),
    });
    expect(response.status).toBe(413);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("rejects too many invalid events even when the body is below the byte limit", async () => {
    const response = await post({
      ...interaction,
      events: Array.from({ length: 257 }, () => ({})),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid session input callback.",
      ok: false,
    });
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it.each([1, 256])("delivers a valid batch of %i events", async (count) => {
    const payload = { ...interaction, events: Array.from({ length: count }, () => settled) };
    expect((await post(payload)).status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenCalledWith(REPLY, payload);
  });

  it("rejects a valid batch beyond the event limit", async () => {
    expect(
      (await post({ ...interaction, events: Array.from({ length: 257 }, () => settled) })).status,
    ).toBe(400);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("accepts the byte boundary and rejects one byte over it", async () => {
    const overhead = JSON.stringify({ ...interaction, pad: "" }).length;
    expect((await post({ ...interaction, pad: "a".repeat(maxBytes - overhead) })).status).toBe(202);
    expect((await post({ ...interaction, pad: "a".repeat(maxBytes - overhead + 1) })).status).toBe(
      413,
    );
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it("counts UTF-8 bytes rather than characters", async () => {
    expect((await post({ ...interaction, pad: "é".repeat(maxBytes / 2) })).status).toBe(413);
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });

  it.each(["subagent-input-request", "turn.completed", "turn.failed"])(
    "applies the byte limit to %s callbacks too",
    async (kind) => {
      expect((await post({ kind, pad: "a".repeat(maxBytes) })).status).toBe(413);
      expect(resumeRunnableHook).not.toHaveBeenCalled();
    },
  );

  it.each(["turn.completed", "turn.failed"])("still delivers valid %s results", async (kind) => {
    const response = await post({
      callId: "delegate",
      kind,
      outcome: {
        kind: "terminal",
        result: { kind: "succeeded", output: "done" },
        usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 },
      },
      output: "done",
      error: "failed",
      subagentName: "deployer",
    });
    expect(response.status).toBe(202);
    expect(resumeRunnableHook).toHaveBeenCalledWith(
      REPLY,
      expect.objectContaining({ kind: "runtime-action-result" }),
    );
  });

  it("preserves the invalid-JSON response", async () => {
    const response = await handle(new Request(UNMARKED, { body: "{", method: "POST" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid JSON body.", ok: false });
    expect(resumeRunnableHook).not.toHaveBeenCalled();
  });
});
