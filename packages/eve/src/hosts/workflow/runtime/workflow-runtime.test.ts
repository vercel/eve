import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { context as apiContext } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";

import {
  ROOT_CONTEXT,
  context as otelContext,
  trace as otelTrace,
} from "#compiled/@opentelemetry/api/index.js";
import {
  HookNotFoundError,
  StreamError,
  WorkflowRunNotFoundError,
} from "#compiled/@workflow/errors/index.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ChannelRequestIdKey, SessionIdKey, SessionTitleKey } from "#context/keys.js";
import { enterSessionProjectionAt, recordPublishedLine } from "#harness/session-machine/current.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  createWorkflowRuntime,
  dispatchWorkflowSessionCommand,
  startWorkflowOnDeployment,
  startWorkflowOnCurrentDeployment,
  storeWorkflowSessionUpload,
} from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowHost } from "#hosts/workflow/host/host.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";
import {
  sessionTimeoutWorkflowReference,
  workflowEntryReference,
  workflowToolRunWorkflowReference,
} from "#hosts/workflow/runtime/workflow-references.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime.js";
import { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import "#runtime/sessions/compiled-session-agent.js";
import { markAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";
import type { TraceCaptureContext, TraceCapturePolicy } from "#shared/trace-policy.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { captureLogRecords } from "#testing/log-records.js";

const OWNER_RUN_ID = "wrun_owner-run";
const getHookByTokenMock = vi.fn();
const getRunRecordMock = vi.fn();
const world = {
  capabilities: { atomicStartHook: { active: true }, deploymentAffinity: true },
  createRunId: () => "owner-run",
  getDeploymentId: vi.fn(async () => "dpl_current"),
  runs: { get: getRunRecordMock },
};
const getRunMock = vi.fn();
const getWorldMock = vi.fn();
const resumeHookMock = vi.fn();
const cancelRunMock = vi.fn();
const startMock = vi.fn();

vi.mock("#compiled/@workflow/core/runtime.js", () => ({
  cancelRun: (...args: unknown[]) => cancelRunMock(...args),
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getRun: (...args: unknown[]) => getRunMock(...args),
  getWorld: (...args: unknown[]) => getWorldMock(...args),
  resumeHook: (...args: unknown[]) => resumeHookMock(...args),
  start: (...args: unknown[]) => startMock(...args),
}));

vi.mock("#runtime/sessions/compiled-agent-cache.js", () => ({
  getCompiledRuntimeAgentBundle: vi.fn(),
}));

beforeEach(() => {
  vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "");
  cancelRunMock.mockResolvedValue(undefined);
  getHookByTokenMock.mockImplementation(async (token: string) => currentSessionHook(token));
  getWorldMock.mockResolvedValue(world);
  getRunRecordMock.mockResolvedValue({ status: "running" });
  getRunMock.mockReturnValue({ status: Promise.resolve("completed") });
  resumeHookMock.mockImplementation(async (token: string) => currentSessionHook(token));
});

afterEach(() => {
  getHookByTokenMock.mockReset();
  getRunMock.mockReset();
  getWorldMock.mockReset();
  resumeHookMock.mockReset();
  cancelRunMock.mockReset();
  startMock.mockReset();
  vi.mocked(getCompiledRuntimeAgentBundle).mockReset();
  vi.unstubAllEnvs();
});

describe("workflowEntryReference", () => {
  it("uses the installed eve package identity for the runtime workflow id", () => {
    const packageInfo = resolveInstalledPackageInfo();

    expect(workflowEntryReference.workflowId).toBe(`workflow//${packageInfo.name}//workflowEntry`);
    expect(workflowEntryReference.workflowId).not.toContain("/src/execution/");
    expect(workflowEntryReference.workflowId).not.toContain("@");
    expect(sessionTimeoutWorkflowReference.workflowId).toBe(
      `workflow//${packageInfo.name}//sessionTimeoutWorkflow`,
    );
    expect(sessionTimeoutWorkflowReference.workflowId).not.toContain("/src/execution/");
    expect(sessionTimeoutWorkflowReference.workflowId).not.toContain("@");
    expect(workflowToolRunWorkflowReference.workflowId).toBe(
      `workflow//${packageInfo.name}//workflowToolRunWorkflow`,
    );
    expect(workflowToolRunWorkflowReference.workflowId).not.toContain("@");
  });
});

describe("startWorkflowOnCurrentDeployment", () => {
  it("detaches Workflow telemetry only from marked agent contexts", async () => {
    const contextManager = new AsyncLocalStorageContextManager().enable();
    apiContext.setGlobalContextManager(contextManager);
    const caller = otelTrace.wrapSpanContext({
      isRemote: false,
      spanId: "2".repeat(16),
      traceFlags: 1,
      traceId: "1".repeat(32),
    });
    const callerContext = otelTrace.setSpan(ROOT_CONTEXT, caller);
    const observedParents: unknown[] = [];
    startMock.mockImplementation(async () => {
      observedParents.push(otelTrace.getSpan(otelContext.active()));
      return { runId: "run-1" };
    });

    try {
      await otelContext.with(callerContext, async () => {
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
        await startWorkflowOnCurrentDeployment(workflowEntryReference, []);
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
      });
      await otelContext.with(markAgentTraceContext(callerContext), async () => {
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
        await startWorkflowOnCurrentDeployment(workflowEntryReference, []);
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
      });
    } finally {
      apiContext.disable();
      contextManager.disable();
    }
    expect(observedParents).toEqual([caller, undefined]);
  });
});

describe("deployment starts", () => {
  it("rejects non-exact deployment selectors", async () => {
    await expect(startWorkflowOnDeployment(workflowEntryReference, [], "latest")).rejects.toThrow(
      "exact deployment id",
    );
    expect(startMock).not.toHaveBeenCalled();
  });
});

describe("createWorkflowRuntime command dispatch", () => {
  const NOT_FOUND_TOKEN = "test:no-such-hook";

  function buildRuntime() {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    return createWorkflowRuntime({ compiledArtifactsSource });
  }

  it("preserves the current send command through a continuation alias", async () => {
    resumeHookMock.mockResolvedValue(currentSessionHook("test:token", "owner-run"));
    const caller = {
      callId: "call-1",
      replyTo: { kind: "hook" as const, token: "parent-turn" },
      subagentName: "research",
    };

    const result = await buildRuntime().dispatchContinuation({
      command: {
        auth: null,
        caller,
        kind: "send",
        payload: { message: "hello" },
        requestId: "req_deliver",
      },
      continuationToken: "test:token",
    });
    expect(result).toEqual({
      sessionId: "owner-run",
      status: "accepted",
      deliveryId: expect.any(String),
    });

    expect(resumeHookMock).toHaveBeenCalledWith(sessionInboxHookToken("test:token"), {
      delivery: expect.objectContaining({
        deliveryId: result.status === "accepted" ? result.deliveryId : undefined,
      }),
      auth: null,
      caller,
      kind: "send",
      payload: { message: "hello" },
      requestId: "req_deliver",
    });
  });

  it("reports a send by session id with no inbox as not active without reading its run", async () => {
    resumeHookMock.mockRejectedValue(new HookNotFoundError("missing"));
    await expect(
      buildRuntime().dispatchSession({
        sessionId: "session-1",
        command: { kind: "send", payload: { message: "Hello" } },
      }),
    ).resolves.toEqual({ status: "session_not_active" });
    expect(getRunMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("dispatches commands through the stable session inbox", async () => {
    resumeHookMock.mockResolvedValue({ runId: "session-1" });

    await expect(
      buildRuntime().dispatchSession({
        command: { deliveryId: "clear-delivery", kind: "clear" },
        sessionId: "session-1",
      }),
    ).resolves.toEqual({ sessionId: "session-1", status: "accepted" });

    expect(resumeHookMock).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("session-1")),
      { deliveryId: "clear-delivery", kind: "clear" },
    );
  });

  it("does not report an accepted command as missing when metadata hydration fails", async () => {
    const logs = captureLogRecords();
    const { HookNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    resumeHookMock.mockResolvedValue({
      runId: "owner",
      get metadata() {
        throw new HookNotFoundError("identity-read");
      },
    });
    await expect(
      buildRuntime().dispatchContinuation({
        continuationToken: "alias",
        command: { kind: "send", payload: { message: "once" } },
      }),
    ).rejects.toThrow("command accepted");
    expect(resumeHookMock).toHaveBeenCalledOnce();
    expect(startMock).not.toHaveBeenCalled();
    expect(getHookByTokenMock).not.toHaveBeenCalled();
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "failed to dispatch session command" }),
    );
  });

  it("preserves the delivery payload through the stable session inbox", async () => {
    resumeHookMock.mockResolvedValue({ runId: "session-1" });

    const result = await buildRuntime().dispatchSession({
      command: { kind: "send", payload: { message: "hello" } },
      sessionId: "session-1",
    });
    expect(result).toEqual({
      sessionId: "session-1",
      status: "accepted",
      deliveryId: expect.any(String),
    });

    expect(resumeHookMock).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("session-1")),
      {
        delivery: expect.objectContaining({
          deliveryId: result.status === "accepted" ? result.deliveryId : undefined,
        }),
        kind: "send",
        payload: { message: "hello" },
      },
    );
  });

  it("acknowledges the exact delivery accepted by the session inbox", async () => {
    resumeHookMock.mockResolvedValue({ runId: "session-1" });
    const delivery = { channelKind: "eve", channelName: "eve", deliveryId: "accepted-delivery" };
    const result = await buildRuntime().dispatchSession({
      command: { kind: "send", payload: { message: "hello" }, delivery },
      sessionId: "session-1",
    });
    expect(result).toEqual({
      sessionId: "session-1",
      status: "accepted",
      deliveryId: delivery.deliveryId,
    });
    expect(resumeHookMock).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("session-1")),
      expect.objectContaining({ delivery }),
    );
  });

  it.each([
    { command: { kind: "send" as const, payload: {} }, status: "session_not_active" },
    {
      command: { kind: "compact" as const, deliveryId: "compact-delivery" },
      status: "no_active_session",
    },
    {
      command: { kind: "clear" as const, deliveryId: "clear-delivery" },
      status: "no_active_session",
    },
    {
      command: { kind: "reset" as const, deliveryId: "reset-delivery" },
      status: "no_active_session",
    },
  ])("maps a missing $command.kind target to $status", async ({ command, status }) => {
    const { HookNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    resumeHookMock.mockRejectedValue(new HookNotFoundError(NOT_FOUND_TOKEN));

    await expect(
      buildRuntime().dispatchContinuation({
        command,
        continuationToken: NOT_FOUND_TOKEN,
      }),
    ).resolves.toEqual({ status });
  });

  it("re-throws unexpected errors from `resumeHook` without logging capabilities", async () => {
    const logs = captureLogRecords();
    const failure = new Error(`transient backing-store outage for ${NOT_FOUND_TOKEN}`);
    resumeHookMock.mockRejectedValue(failure);

    const runtime = buildRuntime();

    await expect(
      runtime.dispatchContinuation({
        command: { deliveryId: "compact-delivery", kind: "compact" },
        continuationToken: NOT_FOUND_TOKEN,
      }),
    ).rejects.toBe(failure);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "failed to dispatch session command" }),
    );
    expect(JSON.stringify(logs.records)).not.toContain(NOT_FOUND_TOKEN);
  });

  it("dispatches guarded cancellation through the stable inbox", async () => {
    resumeHookMock.mockResolvedValue({ runId: "session-1" });

    await expect(
      buildRuntime().dispatchSession({
        command: { deliveryId: "cancel-delivery", kind: "cancel", turnId: "turn-2" },
        sessionId: "session-1",
      }),
    ).resolves.toEqual({ sessionId: "session-1", status: "accepted" });
    expect(resumeHookMock).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("session-1")),
      { deliveryId: "cancel-delivery", kind: "cancel", turnId: "turn-2" },
    );
  });

  it("maps missing and terminal targets to 'no_active_turn'", async () => {
    const { EntityConflictError, HookNotFoundError, RunExpiredError, WorkflowRunNotFoundError } =
      await import("#compiled/@workflow/errors/index.js");
    const errors = [
      new HookNotFoundError(sessionCommandHookToken("session-1")),
      new WorkflowRunNotFoundError("turn-run"),
      new RunExpiredError("turn already completed"),
      new EntityConflictError("turn completed during cancellation"),
    ];

    for (const error of errors) {
      resumeHookMock.mockRejectedValue(error);
      await expect(
        buildRuntime().dispatchSession({
          command: { deliveryId: "cancel-delivery", kind: "cancel" },
          sessionId: "session-1",
        }),
      ).resolves.toEqual({ status: "no_active_turn" });
    }
  });

  it("rethrows unexpected runtime failures", async () => {
    const logs = captureLogRecords();
    const failure = new Error("transient backing-store outage");
    resumeHookMock.mockRejectedValue(failure);

    await expect(
      buildRuntime().dispatchSession({
        command: { deliveryId: "cancel-delivery", kind: "cancel" },
        sessionId: "session-1",
      }),
    ).rejects.toBe(failure);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "error", message: "failed to dispatch session command" }),
    );
  });

  it("waits for reset to release the stable command inbox", async () => {
    const { HookNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    resumeHookMock.mockResolvedValue(currentSessionHook("eve:token", "session-1"));
    getHookByTokenMock
      .mockResolvedValueOnce(currentSessionHook(sessionInboxHookToken("eve:token"), "session-1"))
      .mockImplementation(async (token: string) => {
        throw new HookNotFoundError(token);
      });

    await expect(
      buildRuntime().dispatchContinuation({
        command: { deliveryId: "reset-delivery", kind: "reset", reason: "User requested /new" },
        continuationToken: "eve:token",
      }),
    ).resolves.toEqual({ previousSessionId: "session-1", status: "reset" });
    expect(resumeHookMock).toHaveBeenCalledWith(sessionInboxHookToken("eve:token"), {
      deliveryId: "reset-delivery",
      kind: "reset",
      reason: "User requested /new",
    });
    expect(getHookByTokenMock).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("session-1")),
    );
    expect(getHookByTokenMock).toHaveBeenCalledWith(sessionInboxHookToken("eve:token"));
    expect(cancelRunMock).not.toHaveBeenCalled();
  });

  it("cancels the inbox owner when an accepted reset does not release the inbox", async () => {
    vi.useFakeTimers();
    try {
      const owner = { runId: "owner-run", metadata: { sessionId: "session-1" } };
      resumeHookMock.mockResolvedValue(owner);
      getHookByTokenMock.mockResolvedValue(owner);
      cancelRunMock.mockImplementation(async () => {
        getHookByTokenMock.mockImplementation(async (token: string) => {
          throw new HookNotFoundError(token);
        });
      });

      const reset = buildRuntime().dispatchContinuation({
        command: { kind: "reset", deliveryId: "reset-delivery" },
        continuationToken: "eve:token",
      });
      await Promise.all([
        expect(reset).resolves.toEqual({ previousSessionId: "session-1", status: "reset" }),
        vi.advanceTimersByTimeAsync(30_000),
      ]);
      expect(cancelRunMock).toHaveBeenCalledExactlyOnceWith(world, "owner-run", {
        cancelReason: "Session reset timed out waiting for command inbox release",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not cancel a workflow after its stable inbox moves to a successor", async () => {
    vi.useFakeTimers();
    try {
      const owner = { runId: "owner-run", metadata: { sessionId: "session-1" } };
      resumeHookMock.mockResolvedValue(owner);
      const stableInbox = sessionInboxHookToken(sessionCommandHookToken("session-1"));
      getHookByTokenMock.mockImplementation(async (token: string) =>
        token === stableInbox ? { ...owner, runId: "successor-run" } : owner,
      );

      const reset = buildRuntime().dispatchContinuation({
        command: { kind: "reset", deliveryId: "reset-delivery" },
        continuationToken: "eve:token",
      });
      await Promise.all([
        expect(reset).rejects.toThrow("Timed out waiting for session"),
        vi.advanceTimersByTimeAsync(30_000),
      ]);
      expect(cancelRunMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

function currentSessionHook(token: string, runId = "target-session") {
  const sessionId =
    token.startsWith("eve:session:") && token.endsWith(":inbox")
      ? token.slice("eve:session:".length, -":inbox".length)
      : runId;
  return {
    metadata: { sessionId },
    runId,
    token,
  };
}

describe("createWorkflowRuntime#resolveContinuation", () => {
  function buildRuntime() {
    return createWorkflowRuntime({ compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource });
  }

  it("returns the owning session id from the hook lookup", async () => {
    getHookByTokenMock.mockResolvedValue(currentSessionHook("test:token", "owner-session"));

    await expect(buildRuntime().resolveContinuation("test:token")).resolves.toEqual({
      sessionId: "owner-session",
    });
    expect(getHookByTokenMock).toHaveBeenCalledWith(sessionInboxHookToken("test:token"));
  });

  it("scopes continuation lookups to the served agent for every runtime built from its source", async () => {
    getHookByTokenMock.mockResolvedValue(currentSessionHook("slack@alpha:C1", "alpha-session"));
    const served = createWorkflowRuntime({
      compiledArtifactsSource: { agentId: "alpha" } as RuntimeCompiledArtifactsSource,
    });

    await expect(served.resolveContinuation("slack:C1")).resolves.toEqual({
      sessionId: "alpha-session",
    });
    expect(getHookByTokenMock).toHaveBeenCalledWith(sessionInboxHookToken("slack@alpha:C1"));

    getHookByTokenMock.mockClear();
    await buildRuntime().resolveContinuation("slack:C1");
    expect(getHookByTokenMock).toHaveBeenCalledWith(sessionInboxHookToken("slack:C1"));
  });

  it("returns undefined for an unknown token", async () => {
    const { HookNotFoundError } = await import("#compiled/@workflow/errors/index.js");
    getHookByTokenMock.mockRejectedValue(new HookNotFoundError("test:token"));

    await expect(buildRuntime().resolveContinuation("test:token")).resolves.toBeUndefined();
  });

  it("rethrows unexpected lookup failures without logging the capability", async () => {
    const logs = captureLogRecords();
    const failure = new Error("lookup failed for test:token", {
      cause: new Error("request included test:token"),
    });
    getHookByTokenMock.mockRejectedValue(failure);

    await expect(buildRuntime().resolveContinuation("test:token")).rejects.toBe(failure);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "failed to resolve session by continuation token",
      }),
    );
    expect(JSON.stringify(logs.records)).not.toContain("test:token");
  });
});

describe("createWorkflowRuntime#createSession", () => {
  const adapter: ChannelAdapter = { kind: "http" };

  function createTestTurnAgent() {
    return {
      id: "test-agent",
      instructions: [],
      model: { id: "openai/gpt-5.5" },
      tools: [],
      workspaceSpec: { rootEntries: [] },
    } as const;
  }

  function buildRuntime(compiledArtifactsSource: RuntimeCompiledArtifactsSource) {
    return createWorkflowRuntime({ compiledArtifactsSource });
  }

  function mockBundleAndRun(
    compiledArtifactsSource: RuntimeCompiledArtifactsSource,
    sessionTimeoutMs?: number | false,
  ): void {
    vi.mocked(getCompiledRuntimeAgentBundle).mockResolvedValue({
      compiledArtifactsSource,
      resolvedAgent: {
        config: {
          limits: sessionTimeoutMs === undefined ? undefined : { sessionTimeoutMs },
        },
      },
      turnAgent: createTestTurnAgent(),
    } as never);
    getHookByTokenMock.mockResolvedValue({ runId: "owner-run" });
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
    });
  }

  it("keeps the continuation out of start-failure diagnostics", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    const logs = captureLogRecords();
    const token = "test-only:start-capability";
    const failure = new Error(`Backing store unavailable for ${token}`);
    startMock.mockRejectedValue(failure);

    await expect(
      buildRuntime(compiledArtifactsSource).createSession({
        adapter,
        auth: null,
        continuationToken: token,
        input: { message: "hello" },
      }),
    ).rejects.toBe(failure);
    expect(logs.records).toContainEqual(
      expect.objectContaining({ message: "failed to start workflow run" }),
    );
    expect(JSON.stringify(logs.records)).not.toContain(token);
  });

  it("starts workflowEntry on the deployment accepting the request", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(startMock).toHaveBeenCalledWith(
      workflowEntryReference,
      [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_current",
          input: { message: "hello" },
          retention: 0,
          startClaim: "inbox",
          serializedContext: expect.objectContaining({
            "eve.bundle": { source: compiledArtifactsSource },
            "eve.stateLayout": 1,
            "eve.channel": expect.objectContaining({ kind: "http", state: {} }),
            "eve.otelTraceEnabled": false,
          }),
        },
      ],
      {
        allowReservedAttributes: true,
        allowSpeculativeDecisions: true,
        attributes: {
          "$eve.direct_reply": "1",
          "$eve.is_otel_trace_enabled": "false",
          "$eve.is_trace_content_visible": "false",
          "$eve.prewarm": "1",
          "$eve.session_readers": "-",
          "$eve.stream_version": "27",
          "$eve.title": "hello",
          "$eve.trigger": "http",
          "$eve.type": "session",
          "$eve.version": resolveInstalledPackageInfo().version,
        },
        deploymentId: "dpl_current",
        experimental_retention: 0,
        hook: {
          metadata: { sessionId: OWNER_RUN_ID },
          token: sessionInboxHookToken(sessionCommandHookToken(OWNER_RUN_ID)),
        },
        world: expect.any(Object),
      },
    );
  });

  it("stamps a session with the agent its source names, so a child session stays with its parent's agent", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {
      agentId: "tenant-1/alpha",
      appRoot: "/agents/alpha",
      kind: "disk",
    } satisfies RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(startMock.mock.calls[0]?.[2]).toMatchObject({
      attributes: { "$eve.session_agent": "tenant-1/alpha" },
    });
  });

  it("leaves a session unstamped when its source names no agent", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(startMock.mock.calls[0]?.[2]?.attributes).not.toHaveProperty("$eve.session_agent");
  });

  it("records the channel address a session starts under, without the served agent's scope", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {
      agentId: "tenant-1/alpha",
      appRoot: "/agents/alpha",
      kind: "disk",
    } satisfies RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      continuationToken: "board:b1:a1:thread:t1",
      input: { message: "hello" },
    });

    expect(startMock.mock.calls[0]?.[2]?.attributes).toMatchObject({
      "$eve.session_address": "board:b1:a1:thread:t1",
    });
  });

  it("records a scheduled send's placeholder token as the address", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    const placeholder = `slack:eve-scheduled-send:${"a".repeat(64)}`;

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      continuationToken: placeholder,
      input: { message: "hello" },
    });

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0]?.[2]?.attributes).toMatchObject({
      "$eve.session_address": placeholder,
    });
  });

  it("records no address for a session started without a continuation", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(startMock.mock.calls[0]?.[2]?.attributes).not.toHaveProperty("$eve.session_address");
  });

  it("refuses to start a session on a world without atomic start hooks", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    getWorldMock.mockResolvedValue({ ...world, capabilities: { deploymentAffinity: true } });

    await expect(
      buildRuntime(compiledArtifactsSource).createSession({
        adapter,
        auth: null,
        input: { message: "hello" },
      }),
    ).rejects.toThrow("@workflow/world-postgres 5.1.1 or later");
    expect(startMock).not.toHaveBeenCalled();
  });

  it("returns without waiting for the stable command inbox", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await expect(
      buildRuntime(compiledArtifactsSource).createSession({
        adapter,
        auth: null,
        input: { message: "hello" },
      }),
    ).resolves.toMatchObject({ sessionId: OWNER_RUN_ID });

    expect(getHookByTokenMock).not.toHaveBeenCalled();
  });

  it("returns an MCP invocation without checking continuation ownership", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await expect(
      buildRuntime(compiledArtifactsSource).createSession({
        adapter,
        auth: null,
        continuationToken: "invocation:token",
        externalInvocation: {
          continuationToken: "invocation:token",
          ownerKey: "owner",
        },
        input: { message: "hello" },
      }),
    ).resolves.toMatchObject({ sessionId: OWNER_RUN_ID });

    expect(getHookByTokenMock).not.toHaveBeenCalled();
  });

  it("passes a channel's losing-candidate delivery to the workflow", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    const continuationConflictCommand = {
      auth: null,
      kind: "send" as const,
      payload: { message: "hello" },
    };

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      continuationConflictCommand,
      continuationToken: "slack:thread",
      input: { message: "hello" },
    });

    expect(startMock.mock.calls[0]?.[1][0]).toMatchObject({
      continuationConflictCommand,
    });
  });

  it("stores an explicit title alongside the trace-content policy", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    const message = "<slack_message>\n<content>ship it</content>\n</slack_message>";

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message },
      title: "ship it",
    });

    const [, workflowInput, startOptions] = startMock.mock.calls[0]!;
    expect(workflowInput[0].input.message).toBe(message);
    expect(startOptions.attributes["$eve.is_trace_content_visible"]).toBe("false");
    expect(startOptions.attributes["$eve.is_otel_trace_enabled"]).toBe("false");
    expect(startOptions.attributes["$eve.title"]).toBe("ship it");
    expect(workflowInput[0].serializedContext[SessionTitleKey.name]).toBe("ship it");
  });

  it("passes the configured session timeout to the durable workflow", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource, 86_400_000);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    const [, [workflowInput]] = startMock.mock.calls[0]!;
    expect(workflowInput).toMatchObject({
      input: { message: "hello" },
      sessionTimeoutMs: 86_400_000,
    });
  });

  it("serializes the selected dynamic subagent config for the child workflow", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource, 86_400_000);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await createWorkflowRuntime({
      compiledArtifactsSource,
      dynamicSubagentAgentConfig: {
        description: "Perform deep research.",
        limits: { sessionTimeoutMs: 120_000 },
        model: { id: "anthropic/claude-opus-4.6" },
      },
      nodeId: "subagents/researcher",
    }).createSession({
      adapter,
      auth: null,
      input: { message: "research this" },
    });

    const [, [workflowInput]] = startMock.mock.calls[0]!;
    expect(workflowInput).toMatchObject({
      serializedContext: {
        "eve.dynamicSubagentAgentConfig": {
          description: "Perform deep research.",
          limits: { sessionTimeoutMs: 120_000 },
          model: { id: "anthropic/claude-opus-4.6" },
        },
      },
      sessionTimeoutMs: 120_000,
    });
  });

  it("rejects creating a dynamic subagent session without a selected config", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    vi.mocked(getCompiledRuntimeAgentBundle).mockResolvedValue({
      compiledArtifactsSource,
      resolvedAgent: { config: {} },
      turnAgent: { ...createTestTurnAgent(), configResolver: true },
    } as never);

    await expect(
      createWorkflowRuntime({
        compiledArtifactsSource,
        nodeId: "subagents/researcher",
      }).createSession({
        adapter,
        auth: null,
        input: { message: "research this" },
      }),
    ).rejects.toThrow("Dynamic subagent execution requires a selected concrete agent config.");
    expect(startMock).not.toHaveBeenCalled();
  });

  it("serializes a ctx.agent model override for the child workflow", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource, 86_400_000);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await createWorkflowRuntime({
      agentSessionRuntimeOverrides: {
        model: { contextWindowTokens: 200_000, id: "anthropic/claude-opus-5.5" },
      },
      compiledArtifactsSource,
      nodeId: "subagents/researcher",
    }).createSession({
      adapter,
      auth: null,
      input: { message: "research this" },
    });

    const [, [workflowInput]] = startMock.mock.calls[0]!;
    expect(workflowInput).toMatchObject({
      serializedContext: {
        "eve.agentSessionRuntimeOverrides": {
          model: { contextWindowTokens: 200_000, id: "anthropic/claude-opus-5.5" },
        },
      },
    });
  });

  it("serializes the channel request id into workflow context", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_current");
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
      requestId: "req_run",
    });

    expect(startMock).toHaveBeenCalledWith(
      workflowEntryReference,
      [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_current",
          input: { message: "hello" },
          retention: 0,
          startClaim: "inbox",
          serializedContext: expect.objectContaining({
            [ChannelRequestIdKey.name]: "req_run",
          }),
        },
      ],
      {
        allowReservedAttributes: true,
        allowSpeculativeDecisions: true,
        attributes: {
          "$eve.channel_request_id": "req_run",
          "$eve.direct_reply": "1",
          "$eve.is_otel_trace_enabled": "false",
          "$eve.is_trace_content_visible": "false",
          "$eve.prewarm": "1",
          "$eve.session_readers": "-",
          "$eve.stream_version": "27",
          "$eve.title": "hello",
          "$eve.trigger": "http",
          "$eve.type": "session",
          "$eve.version": resolveInstalledPackageInfo().version,
        },
        deploymentId: "dpl_current",
        experimental_retention: 0,
        hook: {
          metadata: { sessionId: OWNER_RUN_ID },
          token: sessionInboxHookToken(sessionCommandHookToken(OWNER_RUN_ID)),
        },
        world: expect.any(Object),
      },
    );
  });

  it("seeds subagent lineage attributes when starting a delegated session", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    vi.mocked(getCompiledRuntimeAgentBundle).mockResolvedValue({
      compiledArtifactsSource,
      nodeId: "researcher",
      resolvedAgent: { config: {} },
      turnAgent: createTestTurnAgent(),
    } as never);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    getHookByTokenMock.mockResolvedValue({ runId: "subagent-run" });

    await createWorkflowRuntime({
      compiledArtifactsSource,
      nodeId: "researcher",
    }).createSession({
      adapter: { kind: "subagent" },
      auth: null,
      continuationToken: "subagent:parent-session:call-1",
      input: { message: "research this" },
      parent: {
        callId: "call-1",
        rootSessionId: "root-session",
        sessionId: "parent-session",
        turn: { id: "turn-1", sequence: 1 },
      },
    });

    expect(startMock).toHaveBeenCalledWith(workflowEntryReference, expect.any(Array), {
      allowReservedAttributes: true,
      allowSpeculativeDecisions: true,
      attributes: {
        "$eve.direct_reply": "1",
        "$eve.is_otel_trace_enabled": "false",
        "$eve.parent": "parent-session",
        "$eve.parent_call": "call-1",
        "$eve.parent_turn": "turn-1",
        "$eve.prewarm": "1",
        "$eve.session_readers": "-",
        "$eve.root": "root-session",
        "$eve.stream_version": "27",
        "$eve.subagent": "researcher",
        "$eve.is_trace_content_visible": "false",
        "$eve.trigger": "subagent",
        "$eve.type": "subagent",
        "$eve.version": resolveInstalledPackageInfo().version,
      },
      deploymentId: "dpl_current",
      experimental_retention: 0,
      hook: {
        metadata: { sessionId: OWNER_RUN_ID },
        token: sessionInboxHookToken("subagent:parent-session:call-1"),
      },
      world: expect.any(Object),
    });
  });

  it("lets the Workflow world provide its current deployment when Vercel has no id", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    mockBundleAndRun(compiledArtifactsSource);
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith(workflowEntryReference, expect.any(Array), {
      allowReservedAttributes: true,
      allowSpeculativeDecisions: true,
      attributes: {
        "$eve.direct_reply": "1",
        "$eve.is_otel_trace_enabled": "false",
        "$eve.is_trace_content_visible": "false",
        "$eve.prewarm": "1",
        "$eve.session_readers": "-",
        "$eve.stream_version": "27",
        "$eve.title": "hello",
        "$eve.trigger": "http",
        "$eve.type": "session",
        "$eve.version": resolveInstalledPackageInfo().version,
      },
      deploymentId: "dpl_current",
      experimental_retention: 0,
      hook: {
        metadata: { sessionId: OWNER_RUN_ID },
        token: sessionInboxHookToken(sessionCommandHookToken(OWNER_RUN_ID)),
      },
      world: expect.any(Object),
    });
  });

  it("does not open the workflow event stream until the events stream is read", async () => {
    const compiledArtifactsSource = {} as RuntimeCompiledArtifactsSource;
    vi.mocked(getCompiledRuntimeAgentBundle).mockResolvedValue({
      compiledArtifactsSource,
      resolvedAgent: { config: {} },
      turnAgent: createTestTurnAgent(),
    } as never);
    const bytes = new TextEncoder().encode(
      `${JSON.stringify({ at: "2026-09-02T00:00:00.000Z", facts: [{ data: {}, type: "session.started" }] })}\n`,
    );
    const getReadable = vi.fn(
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
    );
    getRunMock.mockReturnValue({ getReadable });
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    getHookByTokenMock.mockResolvedValue({ runId: "owner-run" });

    const handle = await buildRuntime(compiledArtifactsSource).createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    expect(getRunMock).not.toHaveBeenCalled();
    expect(getReadable).not.toHaveBeenCalled();

    const reader = handle.events.getReader();
    const event = await reader.read();
    reader.releaseLock();

    expect(event.value).toMatchObject({
      meta: { position: { index: 0, line: 0 } },
      type: "session.started",
    });
    expect(getRunMock).toHaveBeenCalledWith(OWNER_RUN_ID);
    expect(getReadable).toHaveBeenCalledTimes(1);
  });

  it("rejects a following read of an unknown session before opening its stream", async () => {
    const getReadable = vi.fn();
    getRunMock.mockReturnValue({ getReadable });
    getRunRecordMock.mockRejectedValueOnce(new WorkflowRunNotFoundError("missing-run"));

    await expect(
      buildRuntime({} as RuntimeCompiledArtifactsSource).getEventStream("missing-run"),
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    expect(getReadable).not.toHaveBeenCalled();
  });
});

describe("createWorkflowRuntime#createSession trace seed allocation", () => {
  const adapter: ChannelAdapter = {
    kind: "http",
    instrumentation: { audience: () => "public" },
  };

  function buildRuntime() {
    return createWorkflowRuntime({ compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource });
  }

  function mockBundleAndRun(retention?: AgentWorkflowRetentionDefinition): void {
    vi.mocked(getCompiledRuntimeAgentBundle).mockResolvedValue({
      compiledArtifactsSource: {},
      resolvedAgent: { config: { experimental: { workflow: { retention } } } },
      turnAgent: {
        id: "test-agent",
        instructions: [],
        model: { id: "openai/gpt-5.5" },
        tools: [],
        workspaceSpec: { rootEntries: [] },
      },
    } as never);
    getHookByTokenMock.mockResolvedValue({ runId: "owner-run" });
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
    });
  }

  function installAgentOtelRuntime(
    idGenerator: AgentSpanIdGenerator,
    tracePolicy: TraceCapturePolicy,
  ): void {
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: undefined as never,
      idGenerator,
      otelSettings: {
        tracePolicy,
        recordInputs: false,
        recordOutputs: false,
        traceChannelRequests: false,
      },
      prepareSessionTrace: vi.fn().mockResolvedValue(undefined),
      runInContext: (_op: never, fn: () => unknown) => fn(),
      shutdown: async () => undefined,
    } as never);
  }

  afterEach(() => {
    const global = globalThis as Record<symbol, unknown>;
    delete global[Symbol.for("eve.instrumentation-runtime")];
  });

  it.each<{
    name: string;
    policy: TraceCapturePolicy;
    retention: AgentWorkflowRetentionDefinition | undefined;
  }>([
    { name: "full capture", policy: () => true, retention: undefined },
    { name: "dropped trace", policy: () => false, retention: 0 },
    {
      name: "metadata-only capture",
      policy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
      retention: 0,
    },
    {
      name: "input-only capture",
      policy: () => ({ emit: true, recordInputs: true, recordOutputs: false }),
      retention: 0,
    },
    {
      name: "output-only capture",
      policy: () => ({ emit: true, recordInputs: false, recordOutputs: true }),
      retention: 0,
    },
    {
      name: "throwing policy",
      policy: () => {
        throw new Error("Policy unavailable");
      },
      retention: 0,
    },
  ])(
    "derives Workflow retention from $name without reevaluating the policy",
    async ({ policy, retention }) => {
      const tracePolicy = vi.fn(policy);
      installAgentOtelRuntime(new AgentSpanIdGenerator(), tracePolicy);
      mockBundleAndRun();
      startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

      await buildRuntime().createSession({ adapter, auth: null, input: { message: "hello" } });

      const [, [workflowInput], options] = startMock.mock.calls[0]!;
      expect(options.experimental_retention).toBe(retention);
      expect(workflowInput.retention).toBe(retention);
      expect(tracePolicy).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { authored: 0, capture: true },
    { authored: "default", capture: false },
  ] as const)(
    "honors explicit retention $authored over capture=$capture",
    async ({ authored, capture }) => {
      installAgentOtelRuntime(new AgentSpanIdGenerator(), () => capture);
      mockBundleAndRun(authored);
      startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

      await buildRuntime().createSession({ adapter, auth: null, input: { message: "hello" } });

      const [, [workflowInput], options] = startMock.mock.calls[0]!;
      expect(options.experimental_retention).toBe(authored);
      expect(workflowInput.retention).toBe(authored);
    },
  );

  it.each([
    { audience: "public", development: false, retention: undefined },
    { audience: "private", development: false, retention: 0 },
    { audience: "unknown", development: false, retention: 0 },
    { audience: "private", development: true, retention: undefined },
  ] as const)(
    "uses audience=$audience development=$development without OTel",
    async ({ audience, development, retention }) => {
      vi.stubEnv("EVE_DEV", development ? "1" : "");
      vi.stubEnv("VERCEL_ENV", "production");
      mockBundleAndRun();
      startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

      await buildRuntime().createSession({
        adapter: { kind: "http", instrumentation: { audience: () => audience } },
        auth: null,
        input: { message: "hello" },
      });

      const [, [workflowInput], options] = startMock.mock.calls[0]!;
      expect(options.experimental_retention).toBe(retention);
      expect(workflowInput.retention).toBe(retention);
      expect(workflowInput.serializedContext["eve.sessionTraceSeed"]).toBeUndefined();
    },
  );

  it("allocates a sampled trace seed when the policy is sampled", async () => {
    const idGenerator = new AgentSpanIdGenerator();
    const tracePolicy = vi.fn(() => true);
    installAgentOtelRuntime(idGenerator, tracePolicy);
    mockBundleAndRun();
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime().createSession({
      adapter,
      auth: null,
      channelMetadata: { kind: "http", metadata: {} },
      input: { message: "hello" },
    });

    const [, workflowInput] = startMock.mock.calls[0]!;
    const serialized = workflowInput[0].serializedContext as Record<string, unknown>;
    const seed = serialized["eve.sessionTraceSeed"] as
      | { decision: unknown; traceId: string; traceFlags: number }
      | undefined;
    expect(seed).toBeDefined();
    expect(seed!.decision).toEqual({
      action: "record",
      recordInputs: true,
      recordOutputs: true,
    });
    expect(seed!.traceFlags).toBe(1);
    expect(seed!.traceId).toMatch(/^[0-9a-f]{32}$/u);
    expect(serialized["eve.otelTraceEnabled"]).toBe(true);
    expect(startMock.mock.calls[0]?.[2].attributes["$eve.is_otel_trace_enabled"]).toBe("true");
    expect(tracePolicy).toHaveBeenCalledOnce();
  });

  it("passes the conversation channel to the policy", async () => {
    const idGenerator = new AgentSpanIdGenerator();
    let captured: TraceCaptureContext | undefined;
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: undefined as never,
      idGenerator,
      otelSettings: {
        tracePolicy: (trace: TraceCaptureContext) => {
          captured = trace;
          return true;
        },
        recordInputs: false,
        recordOutputs: false,
        traceChannelRequests: false,
      },
      prepareSessionTrace: vi.fn().mockResolvedValue(undefined),
      runInContext: (_op: never, fn: () => unknown) => fn(),
      shutdown: async () => undefined,
    } as never);
    mockBundleAndRun();
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime().createSession({
      adapter: { kind: "slack" },
      auth: null,
      channelMetadata: { kind: "slack", metadata: {} },
      input: { message: "hello" },
    });

    expect(captured?.channel.kind).toBe("channel:slack");
  });

  it("allocates an unsampled trace seed when the policy is unsampled", async () => {
    installAgentOtelRuntime(new AgentSpanIdGenerator(), () => false);
    mockBundleAndRun();
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime().createSession({
      adapter,
      auth: null,
      channelMetadata: { kind: "http", metadata: { audience: "private" } },
      input: { message: "hello" },
    });

    const [, workflowInput] = startMock.mock.calls[0]!;
    const serialized = workflowInput[0].serializedContext as Record<string, unknown>;
    const seed = serialized["eve.sessionTraceSeed"] as
      | { decision: unknown; traceId: string; traceFlags: number }
      | undefined;
    expect(seed).toBeDefined();
    expect(seed!.decision).toEqual({ action: "drop" });
    expect(seed!.traceFlags).toBe(0);
  });

  it("inherits parent policy and trace while allocating a distinct child span", async () => {
    const tracePolicy = vi.fn(() => false);
    installAgentOtelRuntime(new AgentSpanIdGenerator(), tracePolicy);
    mockBundleAndRun();

    const parentTrace = {
      decision: { action: "record", recordInputs: true, recordOutputs: false } as const,
      spanId: "c".repeat(16),
      traceFlags: 1,
      traceId: "d".repeat(32),
    };
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });
    getHookByTokenMock.mockResolvedValue({ runId: "child-run" });
    await buildRuntime().createSession({
      adapter: { kind: "subagent" },
      auth: null,
      input: { message: "research" },
      parent: {
        callId: "call-1",
        rootSessionId: "root-session",
        sessionId: "parent-session",
        turn: { id: "turn-1", sequence: 1 },
      },
      parentTraceContext: parentTrace,
    });

    const [, workflowInput] = startMock.mock.calls[0]!;
    const serialized = workflowInput[0].serializedContext as Record<string, unknown>;
    const seed = serialized["eve.sessionTraceSeed"] as
      | { traceId: string; spanId: string; traceFlags: number }
      | undefined;
    expect(seed).toMatchObject({
      decision: parentTrace.decision,
      traceFlags: parentTrace.traceFlags,
    });
    expect(seed!.traceId).toBe(parentTrace.traceId);
    expect(seed!.spanId).not.toBe(parentTrace.spanId);
    expect(serialized["eve.parentTraceContext"]).toEqual(parentTrace);
    expect(workflowInput[0].retention).toBe(0);
    expect(startMock.mock.calls[0]?.[2].experimental_retention).toBe(0);
    expect(serialized["eve.otelTraceEnabled"]).toBe(true);
    expect(startMock.mock.calls[0]?.[2].attributes["$eve.is_otel_trace_enabled"]).toBe("true");
    expect(tracePolicy).not.toHaveBeenCalled();
  });

  it("does not allocate a seed when no instrumentation runtime is installed", async () => {
    mockBundleAndRun();
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime().createSession({
      adapter,
      auth: null,
      input: { message: "hello" },
    });

    const [, workflowInput] = startMock.mock.calls[0]!;
    const serialized = workflowInput[0].serializedContext as Record<string, unknown>;
    expect(serialized["eve.sessionTraceSeed"]).toBeUndefined();
    expect(serialized["eve.otelTraceEnabled"]).toBe(false);
  });

  it("does not allocate a seed when the runtime has no prepareSessionTrace", async () => {
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: undefined as never,
      idGenerator: new AgentSpanIdGenerator(),
      otelSettings: {
        tracePolicy: () => true,
        recordInputs: false,
        recordOutputs: false,
        traceChannelRequests: false,
      },
      runInContext: (_op: never, fn: () => unknown) => fn(),
      shutdown: async () => undefined,
    } as never);
    mockBundleAndRun();
    startMock.mockResolvedValue({ runId: OWNER_RUN_ID });

    await buildRuntime().createSession({
      adapter,
      auth: null,
      channelMetadata: { kind: "http", metadata: { audience: "public" } },
      input: { message: "hello" },
    });

    const [, workflowInput] = startMock.mock.calls[0]!;
    const serialized = workflowInput[0].serializedContext as Record<string, unknown>;
    expect(serialized["eve.sessionTraceSeed"]).toBeUndefined();
    expect(serialized["eve.otelTraceEnabled"]).toBe(false);
    expect(startMock.mock.calls[0]?.[2].attributes["$eve.is_otel_trace_enabled"]).toBe("false");
  });
});

describe("createWorkflowRuntime#getLineStream", () => {
  const encoder = new TextEncoder();
  function sessionReadable(onPull: () => void) {
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            onPull();
            controller.enqueue(encoder.encode(`${JSON.stringify({ line: 1 })}\n`));
            controller.close();
          },
        }),
    });
  }

  it("opens a followed stream while it checks the session", async () => {
    let releaseCheck: (run: unknown) => void = () => {};
    getRunRecordMock.mockReturnValue(new Promise((resolve) => (releaseCheck = resolve)));
    let pulled = false;
    sessionReadable(() => (pulled = true));

    const lines = createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getLineStream("session-1");
    await vi.waitFor(() => expect(pulled).toBe(true));
    expect(getRunRecordMock).toHaveBeenCalledWith("session-1", { resolveData: "none" });
    releaseCheck({ status: "running" });

    const reader = (await lines).getReader();
    expect(await reader.read()).toEqual({ done: false, value: { line: 1 } });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });

  it.each(["completed", "failed", "cancelled"] as const)(
    "bounds a followed line stream to history when a %s run leaves its stream open",
    async (status) => {
      getRunRecordMock.mockResolvedValue({ status });
      const stored = [{ line: 0 }, { line: 1 }];
      const cancels: Array<number | undefined> = [];
      getRunMock.mockImplementation(() => ({
        getReadable(readOptions?: { startIndex?: number }) {
          const startIndex = readOptions?.startIndex;
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              if (startIndex === undefined) return;
              for (const record of stored.slice(startIndex)) {
                controller.enqueue(encoder.encode(`${JSON.stringify(record)}\n`));
              }
            },
            cancel() {
              cancels.push(startIndex);
            },
          });
          return Object.assign(readable, { getTailIndex: async () => stored.length - 1 });
        },
      }));

      const runtime = createWorkflowRuntime({
        compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
      });
      const replayed: unknown[] = [];
      for await (const record of await runtime.getLineStream("session-ended", { startIndex: 0 })) {
        replayed.push(record);
      }
      expect(replayed).toEqual(stored);

      const pastTail: unknown[] = [];
      for await (const record of await runtime.getLineStream("session-ended", { startIndex: 2 })) {
        pastTail.push(record);
      }
      expect(pastTail).toEqual([]);
      expect(cancels).toContain(0);
      expect(cancels).toContain(2);
    },
  );

  it("cancels the opened stream when the session check fails", async () => {
    getRunRecordMock.mockRejectedValue(new WorkflowRunNotFoundError("session-1"));
    const cancel = vi.fn();
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel }),
    });

    await expect(
      createWorkflowRuntime({
        compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
      }).getLineStream("session-1"),
    ).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    expect(cancel).toHaveBeenCalled();
  });

  it("pulls a historical stream in parallel with its tail lookup", async () => {
    let releaseRun: (run: unknown) => void = () => {};
    getRunRecordMock.mockReturnValue(new Promise((resolve) => (releaseRun = resolve)));
    let pulled = false;
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled = true;
              controller.enqueue(encoder.encode(`${JSON.stringify({ line: 1 })}\n`));
              controller.close();
            },
          }),
          { getTailIndex: async () => 0 },
        ),
    });

    const lines = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getLineStream("session-1", { follow: false, startIndex: 0 });
    await vi.waitFor(() => expect(pulled).toBe(true));
    expect(getRunRecordMock).toHaveBeenCalledTimes(1);
    releaseRun({ status: "running" });

    const reader = lines.getReader();
    expect(await reader.read()).toEqual({ done: false, value: { line: 1 } });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });

  it("reuses a supplied tailIndex without extra tail lookups on follow: false", async () => {
    const getTailIndex = vi.fn(async () => 0);
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(encoder.encode(`${JSON.stringify({ line: 1 })}\n`));
              controller.close();
            },
          }),
          { getTailIndex },
        ),
    });

    const lines = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getLineStream("session-1", {
      follow: false,
      startIndex: 0,
      tailIndex: Promise.resolve(0),
    });
    const reader = lines.getReader();
    expect(await reader.read()).toEqual({ done: false, value: { line: 1 } });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(getRunRecordMock).not.toHaveBeenCalled();
    expect(getTailIndex).not.toHaveBeenCalled();
  });

  it("cancels the eagerly pulled historical stream when the run is empty", async () => {
    const cancel = vi.fn();
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}), cancel }),
    });

    const lines = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getLineStream("session-1", {
      follow: false,
      startIndex: 0,
      tailIndex: Promise.resolve(-1),
    });
    const reader = lines.getReader();
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalled();
  });

  it("awaits the underlying stream cancel handler when canceled before tail lookup finishes", async () => {
    let releaseCancel: () => void = () => {};
    let cancelFinished = false;
    getRunMock.mockReturnValue({
      getReadable: () =>
        new ReadableStream<Uint8Array>({
          pull: () => new Promise(() => {}),
          cancel: () =>
            new Promise<void>((resolve) => {
              releaseCancel = () => {
                cancelFinished = true;
                resolve();
              };
            }),
        }),
    });

    const lines = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getLineStream("session-1", {
      follow: false,
      startIndex: 0,
      tailIndex: new Promise<number>(() => {}),
    });

    let outerCancelFinished = false;
    const cancelPromise = lines.cancel().then(() => {
      outerCancelFinished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelFinished).toBe(false);
    expect(outerCancelFinished).toBe(false);

    releaseCancel();
    await cancelPromise;
    expect(cancelFinished).toBe(true);
    expect(outerCancelFinished).toBe(true);
  });
});

describe("createWorkflowRuntime#getStreamTailInfo", () => {
  it("resolves tailIndex and streamVersion with a single runs.get call", async () => {
    getRunRecordMock.mockResolvedValue({
      attributes: { "$eve.version": "1.5.0" },
      status: "running",
    });
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(new ReadableStream<Uint8Array>(), { getTailIndex: async () => 4 }),
    });

    const info = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getStreamTailInfo!("session-1");

    expect(info).toEqual({ streamVersion: "27", tailIndex: 4 });
    expect(getRunRecordMock).toHaveBeenCalledTimes(1);
  });
});

describe("createWorkflowRuntime#getStreamVersion", () => {
  it("reads the stream version from run attributes without opening the stream", async () => {
    getRunRecordMock.mockResolvedValue({
      attributes: { "$eve.version": "1.5.0" },
      status: "running",
    });

    const version = await createWorkflowRuntime({
      compiledArtifactsSource: {} as RuntimeCompiledArtifactsSource,
    }).getStreamVersion!("session-1");

    expect(version).toBe("27");
    expect(getRunRecordMock).toHaveBeenCalledWith("session-1", { resolveData: "none" });
    expect(getRunMock).not.toHaveBeenCalled();
  });
});

describe("dispatchWorkflowSessionCommand#emit-data", () => {
  const decoder = new TextDecoder();

  it("writes out-of-band data directly to the session stream without closing it or resuming the inbox", async () => {
    const getInfoMock = vi.fn().mockResolvedValue({ done: false, tailIndex: 2 });
    getWorldMock.mockResolvedValue({
      ...world,
      streams: { getInfo: getInfoMock },
    });
    const written: Uint8Array[] = [];
    const closeSpy = vi.fn();
    let drained = false;
    getRunMock.mockReturnValue({
      getWritable: ({ ops }: { ops?: Promise<void>[] } = {}) => {
        ops?.push(
          Promise.resolve().then(() => {
            drained = true;
          }),
        );
        return new WritableStream<Uint8Array>({
          write(chunk) {
            written.push(chunk);
          },
          close: closeSpy,
        });
      },
    });

    const result = await dispatchWorkflowSessionCommand({
      sessionId: "wrun_session-1",
      command: {
        kind: "emit-data",
        data: {
          kind: "session-title",
          value: { title: "Instant title" },
          id: "current",
        },
      },
    });

    expect(result).toEqual({ sessionId: "wrun_session-1", status: "accepted" });
    expect(getInfoMock).toHaveBeenCalledWith("wrun_session-1", "strm_session-1_user");
    expect(resumeHookMock).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(drained).toBe(true);
    expect(written).toHaveLength(1);
    expect(JSON.parse(decoder.decode(written[0]).trim())).toMatchObject({
      outOfBand: true,
      facts: [
        {
          type: "data.emitted",
          data: { id: "current", kind: "session-title", value: { title: "Instant title" } },
        },
      ],
    });
  });

  it.each([
    {
      label: "empty stream",
      setup: () => vi.fn().mockResolvedValue({ done: false, tailIndex: -1 }),
    },
    {
      label: "missing stream (404)",
      setup: () => vi.fn().mockRejectedValue(new StreamError("Not found", { status: 404 })),
    },
  ])(
    "falls back to the session inbox when the stream is not opened yet ($label)",
    async ({ setup }) => {
      getWorldMock.mockResolvedValue({
        ...world,
        streams: { getInfo: setup() },
      });

      const result = await dispatchWorkflowSessionCommand({
        sessionId: "wrun_session-new",
        command: {
          kind: "emit-data",
          data: {
            kind: "session-title",
            value: { title: "Early title" },
          },
        },
      });

      expect(result).toMatchObject({ sessionId: "wrun_session-new", status: "accepted" });
      expect(resumeHookMock).toHaveBeenCalledTimes(1);
      expect(getRunMock).not.toHaveBeenCalled();
    },
  );

  it("returns no_active_session without writing when the session stream is already closed", async () => {
    getWorldMock.mockResolvedValue({
      ...world,
      streams: { getInfo: vi.fn().mockResolvedValue({ done: true, tailIndex: 4 }) },
    });

    const result = await dispatchWorkflowSessionCommand({
      sessionId: "wrun_session-ended",
      command: {
        kind: "emit-data",
        data: {
          kind: "session-title",
          value: { title: "Late title" },
        },
      },
    });

    expect(result).toEqual({ status: "no_active_session" });
    expect(resumeHookMock).not.toHaveBeenCalled();
    expect(getRunMock).not.toHaveBeenCalled();
  });

  it("returns no_active_session without writing when invoked from an ended session's ambient context before stream close", async () => {
    const getInfoMock = vi.fn().mockResolvedValue({ done: false, tailIndex: 2 });
    getWorldMock.mockResolvedValue({
      ...world,
      streams: { getInfo: getInfoMock },
    });

    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "wrun_session-ending");
    enterSessionProjectionAt(ctx, initialSessionProjection());
    recordPublishedLine(
      ctx,
      {
        at: "2026-12-08T00:00:00.000Z",
        facts: [{ type: "session.ended", data: { outcome: "failed" } }],
      },
      1,
      [{ type: "session.ended", data: { outcome: "failed" } }],
    );

    const result = await contextStorage.run(ctx, () =>
      dispatchWorkflowSessionCommand({
        sessionId: "wrun_session-ending",
        command: {
          kind: "emit-data",
          data: {
            kind: "session-title",
            value: { title: "After session.ended" },
          },
        },
      }),
    );

    expect(result).toEqual({ status: "no_active_session" });
    expect(getInfoMock).not.toHaveBeenCalled();
    expect(resumeHookMock).not.toHaveBeenCalled();
    expect(getRunMock).not.toHaveBeenCalled();
  });
});

describe("storeWorkflowSessionUpload & workflowHost.uploadStore", () => {
  const MIB = 1024 * 1024;
  const SESSION_ID = "wrun_upload-owner";
  const UPLOAD_ID = "6d5c4b3a-2918-4f7e-8d6c-5b4a39281706";
  const UPLOAD_NAMESPACE = "eve.upload.6d5c4b3a-2918-4f7e-8d6c-5b4a39281706";
  const SESSION_HOOK_TOKEN = "eve:inbox:v1:eve:session:wrun_upload-owner:inbox";
  const uploadStore = workflowHost.uploadStore!;

  function chunkedStream(
    chunks: readonly Uint8Array[],
    tailIndex: number,
  ): ReadableStream<Uint8Array> {
    return Object.assign(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { getTailIndex: async () => tailIndex },
    );
  }

  it("writes a 2.5 MiB upload as three chunks into the upload namespace and awaits its durable ops", async () => {
    const chunks: Uint8Array[] = [];
    const namespaces: unknown[] = [];
    const closeSpy = vi.fn();
    let drained = false;
    getRunMock.mockReturnValue({
      getWritable: (options: { namespace?: string; ops?: Promise<void>[] } = {}) => {
        namespaces.push(options.namespace);
        options.ops?.push(
          Promise.resolve().then(() => {
            drained = true;
          }),
        );
        return new WritableStream<Uint8Array>({
          close: closeSpy,
          write(chunk) {
            chunks.push(chunk);
          },
        });
      },
    });
    const bytes = new Uint8Array(2 * MIB + MIB / 2);
    for (let index = 0; index < bytes.byteLength; index += 1) {
      bytes[index] = index % 251;
    }

    await storeWorkflowSessionUpload(SESSION_ID, UPLOAD_ID, bytes);

    expect(namespaces).toEqual([UPLOAD_NAMESPACE]);
    expect(chunks.map((chunk) => chunk.byteLength)).toEqual([MIB, MIB, MIB / 2]);
    const written = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    expect(written.equals(Buffer.from(bytes))).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(drained).toBe(true);
  });

  it("writes one empty chunk for a zero-byte upload so the stored stream still exists", async () => {
    const chunks: Uint8Array[] = [];
    const closeSpy = vi.fn();
    getRunMock.mockReturnValue({
      getWritable: () =>
        new WritableStream<Uint8Array>({
          close: closeSpy,
          write(chunk) {
            chunks.push(chunk);
          },
        }),
    });

    await storeWorkflowSessionUpload(SESSION_ID, UPLOAD_ID, new Uint8Array(0));

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.byteLength).toBe(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses an upload when no hook holds the session", async () => {
    getHookByTokenMock.mockRejectedValue(new HookNotFoundError(SESSION_HOOK_TOKEN));

    await expect(
      storeWorkflowSessionUpload(SESSION_ID, UPLOAD_ID, new Uint8Array([1])),
    ).rejects.toBeInstanceOf(SessionNotActiveError);
    expect(getHookByTokenMock).toHaveBeenCalledWith(SESSION_HOOK_TOKEN);
    expect(getRunMock).not.toHaveBeenCalled();
  });

  it("refuses an upload whose owner run was built by a deployment this World cannot run", async () => {
    getWorldMock.mockResolvedValue({
      ...world,
      capabilities: { atomicStartHook: { active: true } },
    });
    getHookByTokenMock.mockResolvedValue(
      currentSessionHook(SESSION_HOOK_TOKEN, "wrun_upload-retired"),
    );
    getRunRecordMock.mockResolvedValue({
      attributes: { "$eve.version": "0.0.0-retired" },
      status: "running",
    });

    await expect(
      storeWorkflowSessionUpload(SESSION_ID, UPLOAD_ID, new Uint8Array([1])),
    ).rejects.toBeInstanceOf(SessionStrandedError);
    expect(getRunMock).not.toHaveBeenCalled();
  });

  it("reassembles a multi-chunk upload read byte for byte", async () => {
    const getReadable = vi.fn(() =>
      chunkedStream(
        [Buffer.from("chunk-one"), Buffer.from("chunk-two"), Buffer.from("chunk-three")],
        2,
      ),
    );
    getRunMock.mockReturnValue({ getReadable });

    const result = await uploadStore.read(SESSION_ID, UPLOAD_ID, 1024);

    expect(result).toEqual({
      bytes: new Uint8Array(Buffer.from("chunk-onechunk-twochunk-three")),
      kind: "ok",
    });
    expect(getReadable).toHaveBeenCalledWith({ namespace: UPLOAD_NAMESPACE });
  });

  it("reports a missing upload when the namespace stream holds no chunks", async () => {
    const cancel = vi.fn();
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(new ReadableStream<Uint8Array>({ cancel }), {
          getTailIndex: async () => -1,
        }),
    });

    await expect(uploadStore.read(SESSION_ID, UPLOAD_ID, 1024)).resolves.toEqual({
      kind: "missing",
    });
    expect(cancel).toHaveBeenCalled();
  });

  it("reports a missing upload when the World answers 404 for the namespace stream", async () => {
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(new ReadableStream<Uint8Array>(), {
          getTailIndex: async () => {
            throw new StreamError("Not found", { status: 404 });
          },
        }),
    });

    await expect(uploadStore.read(SESSION_ID, UPLOAD_ID, 1024)).resolves.toEqual({
      kind: "missing",
    });
  });

  it("stops reading and reports the byte length once the upload exceeds maxBytes", async () => {
    const cancel = vi.fn();
    getRunMock.mockReturnValue({
      getReadable: () =>
        Object.assign(
          new ReadableStream<Uint8Array>({
            cancel,
            start(controller) {
              controller.enqueue(new Uint8Array(4));
              controller.enqueue(new Uint8Array(4));
              controller.enqueue(new Uint8Array(4));
              controller.close();
            },
          }),
          { getTailIndex: async () => 3 },
        ),
    });

    await expect(uploadStore.read(SESSION_ID, UPLOAD_ID, 6)).resolves.toEqual({
      byteLength: 8,
      kind: "too-large",
    });
    expect(cancel).toHaveBeenCalled();
  });
});
