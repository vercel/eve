import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { Runtime, SessionCommand, SessionCommandResult } from "#channel/types.js";
import { createAgent } from "#embed/create-agent.js";
import { registerInProcessRuntime } from "#execution/hosts.js";
import { createFencedChannelRuntime as createLocalRuntime } from "#hosts/runtime/fenced-channel-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessions } from "#public/server/index.js";

const prewarmWorkflowSessionMock = vi.fn();
const getWorldMock = vi.fn();

vi.mock("#hosts/workflow/runtime/session-prewarm.js", () => ({
  prewarmWorkflowSession: (...args: unknown[]) => prewarmWorkflowSessionMock(...args),
}));
vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  cancelRun: vi.fn(),
  getHookByToken: vi.fn(),
  getRun: vi.fn(),
  getWorld: () => getWorldMock(),
  resumeHook: vi.fn(),
  start: vi.fn(),
}));

async function collectEvents(
  iterable: AsyncIterable<SessionStreamEvent>,
): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function createFakeRuntime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation: vi.fn(),
    dispatchSession: vi.fn(),
    getEventStream: vi.fn(),
    getLineStream: vi.fn(),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  resetTestRealm();
  vi.unstubAllEnvs();
  prewarmWorkflowSessionMock.mockReset();
  getWorldMock.mockReset();
  getWorldMock.mockRejectedValue(new Error("Unsupported in eve: @workflow/core createWorld()"));
});

afterEach(() => {
  resetTestRealm();
  vi.unstubAllEnvs();
});

describe("eve/server with registered InProcessRuntime (no Workflow World)", () => {
  it("supports sessions.attach (follow: true and false), sessions.prewarm, and sessions.end", async () => {
    const agent = await createAgent({
      experimental: { workflow: { retention: "default" } },
      model: markMockModel(new MockLanguageModelV4()),
      name: "server-in-process",
    });
    const runtime = createLocalRuntime({ agent });
    const unregister = registerInProcessRuntime(runtime);

    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: {},
      });
      const { sessionId } = handle;

      await expect(sessions.prewarm(sessionId)).resolves.toEqual({ status: "ready" });
      await expect(sessions.prewarm("session_missing")).resolves.toEqual({
        status: "no_active_session",
      });

      const following = collectEvents(sessions.attach(sessionId).stream());

      const auth = {
        attributes: {},
        authenticator: "app",
        principalId: "eve:app",
        principalType: "runtime",
      };
      const delivery = await sessions.end(sessionId, { auth, reason: "cleanup" });
      expect(delivery.sessionId).toBe(sessionId);

      const endResult = await delivery.result();
      expect(endResult.status).toBe("completed");
      expect(endResult.sessionId).toBe(sessionId);
      expect(endResult.deliveryId).toBe(delivery.deliveryId);

      const streamed = await following;
      expect(streamed.some((event) => event.type === "session.started")).toBe(true);
      expect(streamed.some((event) => event.type === "session.ended")).toBe(true);

      const history = await collectEvents(sessions.attach(sessionId).stream({ follow: false }));
      expect(history.map((event) => event.type)).toEqual(streamed.map((event) => event.type));

      await expect(sessions.prewarm(sessionId)).resolves.toEqual({ status: "no_active_session" });
      await expect(sessions.end(sessionId)).rejects.toBeInstanceOf(SessionNotActiveError);
      expect(getWorldMock).not.toHaveBeenCalled();
    } finally {
      unregister();
      await runtime.dispose();
    }
  });
});

describe("eve/server sessions.end()", () => {
  it("dispatches a reset command with auth and reason and returns a delivery over recorded history", async () => {
    const auth = {
      attributes: {},
      authenticator: "app",
      principalId: "eve:app",
      principalType: "runtime",
    };
    let capturedDeliveryId = "";
    const dispatchSpy = vi.fn();
    const dispatchSession: Runtime["dispatchSession"] = async <
      TCommand extends SessionCommand,
    >(input: {
      readonly command: TCommand;
      readonly sessionId: string;
    }) => {
      dispatchSpy(input);
      if (input.command.kind === "reset") {
        capturedDeliveryId = input.command.deliveryId;
      }
      return {
        previousSessionId: "wrun_session_1",
        status: "reset",
      } as SessionCommandResult<TCommand>;
    };
    const getEventStream = vi.fn(async () => {
      const events: SessionStreamEvent[] = [
        {
          data: { deliveryId: capturedDeliveryId },
          meta: { at: "2026-11-23T00:00:00.000Z", position: { index: 0, line: 1 } },
          type: "delivery.admitted",
        },
        {
          data: { deliveryId: capturedDeliveryId, outcome: "applied" },
          meta: { at: "2026-11-23T00:00:00.000Z", position: { index: 1, line: 1 } },
          type: "delivery.settled",
        },
        {
          data: { cause: { deliveryId: capturedDeliveryId }, outcome: "completed" },
          meta: { at: "2026-11-23T00:00:00.000Z", position: { index: 2, line: 1 } },
          type: "session.ended",
        },
      ];
      return new ReadableStream<SessionStreamEvent>({
        start(controller) {
          for (const event of events) controller.enqueue(event);
          controller.close();
        },
      });
    });

    const unregister = registerInProcessRuntime(
      createFakeRuntime({ dispatchSession, getEventStream }),
    );
    try {
      const delivery = await sessions.end("wrun_session_1", { auth, reason: "scheduled sweep" });

      expect(dispatchSpy).toHaveBeenCalledWith({
        command: {
          auth,
          deliveryId: capturedDeliveryId,
          kind: "reset",
          reason: "scheduled sweep",
        },
        sessionId: "wrun_session_1",
      });
      expect(delivery.sessionId).toBe("wrun_session_1");
      expect(delivery.deliveryId).toBe(capturedDeliveryId);
      const result = await delivery.result();
      expect(result.status).toBe("completed");
      expect(result.sessionId).toBe("wrun_session_1");
      expect(result.deliveryId).toBe(capturedDeliveryId);
      expect(getEventStream).toHaveBeenCalledWith("wrun_session_1", {
        follow: false,
        signal: undefined,
      });
    } finally {
      unregister();
    }
  });

  it("throws SessionNotActiveError when the session is not active", async () => {
    const dispatchSession: Runtime["dispatchSession"] = async <TCommand extends SessionCommand>() =>
      ({ status: "no_active_session" }) as SessionCommandResult<TCommand>;
    const unregister = registerInProcessRuntime(createFakeRuntime({ dispatchSession }));
    try {
      await expect(sessions.end("wrun_inactive")).rejects.toBeInstanceOf(SessionNotActiveError);
    } finally {
      unregister();
    }
  });
});

describe("eve/server in a standalone Workflow deployment", () => {
  let standalone: typeof sessions;

  beforeEach(async () => {
    vi.resetModules();
    standalone = (await import("#public/server/index.js")).sessions;
  });

  it("reports missing history without first loading the Workflow runtime", async () => {
    const { getRun } = await import("#hosts/workflow/runtime/runtime.js");
    const { WorkflowRunNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    const missing = new WorkflowRunNotFoundError("wrun_missing");
    vi.mocked(getRun).mockImplementationOnce(() => {
      throw missing;
    });

    await expect(
      collectEvents(standalone.attach("wrun_missing").stream({ follow: false })),
    ).rejects.toBe(missing);
  });

  it("reports an inactive session without first loading the Workflow runtime", async () => {
    const { resumeHook } = await import("#hosts/workflow/runtime/runtime.js");
    const { WorkflowRunNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    getWorldMock.mockResolvedValue({});
    vi.mocked(resumeHook).mockRejectedValueOnce(new WorkflowRunNotFoundError("wrun_missing"));

    await expect(standalone.end("wrun_missing")).rejects.toMatchObject({
      code: "session_not_active",
    });
  });

  it("passes trimmed VERCEL_DEPLOYMENT_ID to prewarmWorkflowSession without calling getWorld()", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "  dpl_current  ");
    prewarmWorkflowSessionMock.mockResolvedValue({ status: "accepted" });

    await expect(standalone.prewarm("wrun_session_1")).resolves.toEqual({ status: "accepted" });
    expect(prewarmWorkflowSessionMock).toHaveBeenCalledWith("wrun_session_1", "dpl_current");
    expect(getWorldMock).not.toHaveBeenCalled();
  });

  it("falls back to the world deployment id when the world supports deployment affinity", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    getWorldMock.mockResolvedValue({
      capabilities: { deploymentAffinity: true },
      getDeploymentId: vi.fn().mockResolvedValue("dpl_world"),
    });
    prewarmWorkflowSessionMock.mockResolvedValue({ status: "accepted" });

    await expect(standalone.prewarm("wrun_session_1")).resolves.toEqual({ status: "accepted" });
    expect(prewarmWorkflowSessionMock).toHaveBeenCalledWith("wrun_session_1", "dpl_world");
  });

  it("passes undefined deployment id when the world has no deployment affinity", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    getWorldMock.mockResolvedValue({
      capabilities: { deploymentAffinity: false },
      getDeploymentId: vi.fn().mockResolvedValue("dpl_local"),
    });
    prewarmWorkflowSessionMock.mockResolvedValue({ status: "unsupported" });

    await expect(standalone.prewarm("wrun_session_1")).resolves.toEqual({ status: "unsupported" });
    expect(prewarmWorkflowSessionMock).toHaveBeenCalledWith("wrun_session_1", undefined);
  });

  it("exposes prewarmSession on createWorkflowRuntime() directly", async () => {
    const { createWorkflowRuntime } = await import("#hosts/workflow/runtime/workflow-runtime.js");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_direct");
    prewarmWorkflowSessionMock.mockResolvedValue({ status: "ready" });
    const runtime = createWorkflowRuntime();

    await expect(runtime.prewarmSession?.("wrun_session_2")).resolves.toEqual({ status: "ready" });
    expect(prewarmWorkflowSessionMock).toHaveBeenCalledWith("wrun_session_2", "dpl_direct");
  });
});
