import { createTestSessionState } from "#testing/session-state.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";

import { HookConflictError, HookNotFoundError, WorkflowWorldError } from "@workflow/errors";
import { IncompatibleStateLayoutError } from "#execution/session/serialize-context.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import {
  abortHandoffPortalStep,
  deliverHandoffPortalStep,
  prepareSuccessorStep,
  signalSessionAnchorStep,
  signalSessionOwnerActivationStep,
  startSuccessorStep,
  sendSessionHandoverPartStep,
  type SuccessorStartInput,
} from "#hosts/workflow/session/handoff-steps.js";
import type { HandoffPortalHookHandle } from "#execution/session/entry-input.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { positionState } from "#testing/session-machine.js";
import { captureLogRecords } from "#testing/log-records.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { AgentSandbox, SessionAgent } from "#execution/session/session-agent.js";
import { DefaultSandbox } from "#sandbox/providers/default.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";

const cancelRunMock = vi.fn();
const deserializeContextMock = vi.fn();
const readDurableSessionMock = vi.fn();
const setAttributesMock = vi.fn();
const getWorldMock = vi.fn(async () => ({}));
const getRunMock = vi.fn();
const resumeHookMock = vi.fn();
const getHookByTokenMock = vi.fn();
const startWorkflowOnDeploymentMock = vi.fn();

vi.mock("@workflow/core", () => ({
  setAttributes: (...args: unknown[]) => setAttributesMock(...args),
  getWorkflowMetadata: () => ({ workflowRunId: "source-run" }),
  getStepMetadata: () => ({ stepId: "handover-step", attempt: 2 }),
}));

afterEach(() => vi.restoreAllMocks());

describe("handover trace events", () => {
  it.each([0, 2])(
    "traces the first submission and final marker for %i buffered payloads",
    async (count) => {
      const span = Object.assign(
        trace.wrapSpanContext({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }),
        {
          setAttribute: vi.fn(),
          addEvent: vi.fn(),
        },
      );
      vi.spyOn(trace, "getActiveSpan").mockReturnValue(span);
      resumeHookMock.mockResolvedValue({ runId: "successor-run" });
      const input = { bufferedPayloadCount: count, sessionId: "session-1" };
      if (count > 0) {
        await sendSessionHandoverPartStep({
          ...input,
          part: {
            attemptKey: "source-run:0",
            index: 0,
            payloads: [{ kind: "send", payload: { message: "private message" } }],
          },
        });
      }
      await sendSessionHandoverPartStep({
        ...input,
        part: { attemptKey: "source-run:0", index: count, payloads: [], final: true },
      });
      expect(span.addEvent.mock.calls.map(([name]) => name)).toEqual(
        count === 0
          ? ["eve.session.handover.forwarding_started", "eve.session.handover.final_submitted"]
          : [
              "eve.session.handover.forwarding_started",
              "eve.session.handover.part_submitted",
              "eve.session.handover.final_submitted",
            ],
      );
      expect(span.addEvent).toHaveBeenLastCalledWith("eve.session.handover.final_submitted", {
        "eve.session.id": "session-1",
        "eve.handoff.attempt_key": "source-run:0",
        "workflow.run.id": "source-run",
        "workflow.step.id": "handover-step",
        "eve.handoff.step_attempt": 2,
        "eve.handoff.buffered_payload_count": count,
        "eve.handoff.part_index": count,
        "eve.handoff.destination_run_id": "successor-run",
      });
      expect(JSON.stringify(span.addEvent.mock.calls)).not.toContain("private message");
      span.addEvent.mockImplementation(() => {
        throw new Error("exporter failed");
      });
      await expect(
        sendSessionHandoverPartStep({
          ...input,
          part: { attemptKey: "source-run:0", index: count, payloads: [], final: true },
        }),
      ).resolves.toBe("delivered");
    },
  );
});

vi.mock("#execution/session/serialize-context.js", async (importOriginal) => ({
  ...(await importOriginal()),
  deserializeContext: (...args: unknown[]) => deserializeContextMock(...args),
}));
vi.mock("#execution/durable-session-read.js", async (importOriginal) => ({
  ...(await importOriginal()),
  readDurableSession: (...args: unknown[]) => readDurableSessionMock(...args),
}));
vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => ({
  ...(await importOriginal()),
  cancelRun: (...args: unknown[]) => cancelRunMock(...args),
  getRun: (...args: unknown[]) => getRunMock(...args),
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getWorld: () => getWorldMock(),
  resumeHook: (...args: unknown[]) => resumeHookMock(...args),
}));
vi.mock("#hosts/workflow/runtime/workflow-runtime.js", async (importOriginal) => ({
  ...(await importOriginal()),
  startWorkflowOnDeployment: (...args: unknown[]) => startWorkflowOnDeploymentMock(...args),
}));

function contextWithAgent(registry?: AgentSandbox["registry"]) {
  const agent: Pick<SessionAgent, "sandbox"> = {
    sandbox: async () =>
      registry === undefined
        ? undefined
        : { registry, template: { compiledArtifactsSource: { kind: "bundled" } } },
  };
  const get = vi.fn((key: unknown) => (key === SessionAgentKey ? agent : undefined));
  return { context: { get }, get };
}

const SOURCE_TOKENS = ["eve:session:session-1", "channel:alias"];

describe("prepareSuccessorStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hydrates the target bundle and durable state, then records this owner", async () => {
    const { context, get } = contextWithAgent();
    deserializeContextMock.mockResolvedValue(context);
    readDurableSessionMock.mockReturnValue({});
    const checkpoint = createCheckpoint();

    await expect(validate(checkpoint)).resolves.toEqual({ kind: "valid" });

    expect(get).toHaveBeenCalledWith(SessionAgentKey);
    expect(readDurableSessionMock).toHaveBeenCalledWith(checkpoint.sessionState);
    expect(setAttributesMock).toHaveBeenCalledWith(
      expect.objectContaining({ "$eve.session": "session-1" }),
      { allowReservedAttributes: true },
    );
  });

  it.each([
    ["every address is still the source's", ["run-a", "run-a"], "valid"],
    ["another run now holds an alias", ["run-a", "run-other"], "source-gone"],
    ["an address is no longer held", ["run-a", undefined], "source-gone"],
  ] as const)("checks the source still holds its addresses: %s", async (_name, holders, kind) => {
    deserializeContextMock.mockResolvedValue(contextWithAgent().context);
    readDurableSessionMock.mockReturnValue({});
    getHookByTokenMock.mockImplementation(async (token: string) => {
      const runId = holders[token.includes("channel:alias") ? 1 : 0];
      if (runId === undefined) throw new HookNotFoundError(token);
      return { runId };
    });

    await expect(
      prepareSuccessorStep({
        migration: { kind: "current", checkpoint: createCheckpoint() },
        sessionId: "session-1",
        source: { hookTokens: SOURCE_TOKENS, runId: "run-a" },
      }),
    ).resolves.toEqual({ kind });
    expect(getHookByTokenMock.mock.calls.map(([token]) => token)).toEqual(
      SOURCE_TOKENS.map(sessionInboxHookToken),
    );
    expect(setAttributesMock).toHaveBeenCalledTimes(kind === "valid" ? 1 : 0);
  });

  it("ignores a sandbox record saved before the provider redesign", async () => {
    deserializeContextMock.mockResolvedValue(contextWithAgent().context);
    readDurableSessionMock.mockReturnValue({
      sandboxState: {
        initialized: true,
        session: { backendName: "vercel", sessionKey: "old", metadata: {} },
      },
    });

    await expect(validate(createCheckpoint())).resolves.toEqual({ kind: "valid" });
  });

  it("accepts a sandbox record DefaultSandbox saved under the provider it picked", async () => {
    const environment = DefaultSandbox.environment();
    deserializeContextMock.mockResolvedValue(
      contextWithAgent({
        sandbox: { definition: { environment, kind: "independent" } },
      } as never).context,
    );
    readDurableSessionMock.mockReturnValue({
      sandboxState: {
        session: {
          providerName: "vercel",
          state: { sandboxName: "eve-sbx-vercel-old", version: 3 },
          stateProtocolVersion: 1,
        },
      },
    });

    await expect(validate(createCheckpoint())).resolves.toEqual({ kind: "valid" });
  });

  it("accepts a sandbox record whose provider changed between deployments", async () => {
    deserializeContextMock.mockResolvedValue(contextWithAgent().context);
    readDurableSessionMock.mockReturnValue({
      sandboxState: {
        session: {
          providerName: "default",
          state: { sandboxName: "eve-sbx-default-old", version: 3 },
          stateProtocolVersion: 1,
        },
      },
    });

    await expect(validate(createCheckpoint())).resolves.toEqual({ kind: "valid" });
  });

  it("rejects an incompatible turn state with the current checkpoint version", async () => {
    deserializeContextMock.mockResolvedValue(contextWithAgent().context);
    readDurableSessionMock.mockReturnValue({
      state: {
        "eve.harness.turnState": { version: 99 },
      },
    });
    await expect(validate(createCheckpoint())).rejects.toThrow(
      "pre-v20 turn shape without batches",
    );
  });

  it("reports a checkpoint that could not be upgraded without reading it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const detail = "checkpoint version 7 is outside the supported range";

    await expect(
      prepareSuccessorStep({
        migration: { kind: "incompatible", detail },
        sessionId: "session-1",
        source: NO_ADDRESSES,
      }),
    ).resolves.toEqual({ kind: "incompatible", reason: "checkpoint-version" });
    expect(deserializeContextMock).not.toHaveBeenCalled();
    expect(setAttributesMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("cannot read the checkpoint"),
      expect.objectContaining({ detail, sessionId: "session-1" }),
    );
    warn.mockRestore();
  });

  it("answers rather than retries when saved state has no owner here", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    deserializeContextMock.mockRejectedValue(new IncompatibleStateLayoutError("acme-crm.requests"));

    await expect(validate(createCheckpoint())).resolves.toEqual({
      kind: "incompatible",
      reason: "checkpoint-version",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("cannot read the checkpoint"),
      expect.objectContaining({ detail: expect.stringContaining('"acme-crm.requests"') }),
    );
    warn.mockRestore();
  });

  it.each([undefined, -1, NaN, Infinity, "30000", true])(
    "rejects an invalid renewal duration (%s)",
    async (sessionTimeoutMs) => {
      const checkpoint = { ...createCheckpoint(), sessionTimeoutMs } as SessionCheckpoint;
      await expect(validate(checkpoint)).rejects.toThrow("invalid timeout duration");
      expect(deserializeContextMock).not.toHaveBeenCalled();
    },
  );
});

describe("startSuccessorStep", () => {
  const forcingWorld = { capabilities: { hookForceClaim: true, hookRetention: { active: true } } };

  beforeEach(() => {
    vi.clearAllMocks();
    getWorldMock.mockResolvedValue(forcingWorld);
    readDurableSessionMock.mockReturnValue({ state: undefined });
  });

  it("sets maxRetries=0 so speculative run-ahead does not start or transfer to a successor before handoff eligibility commits", () => {
    expect(startSuccessorStep.maxRetries).toBe(0);
    expect(deliverHandoffPortalStep.maxRetries).toBe(0);
  });

  it.each([
    ["force-claim", { hookRetention: { active: true } }],
    ["hook retention", { hookForceClaim: true }],
  ])("starts nothing on a World without %s support", async (_name, capabilities) => {
    getWorldMock.mockResolvedValue({ capabilities });
    const records = captureLogRecords();
    await expect(startSuccessorStep(startInput())).resolves.toEqual({ kind: "unsupported" });
    expect(startWorkflowOnDeploymentMock).not.toHaveBeenCalled();
    expect(records.records).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("cannot force-claim hooks") }),
    );
  });

  it("starts nothing when the checkpoint still holds work", async () => {
    readDurableSessionMock.mockReturnValue({
      state: positionState({ sequence: 1, turnId: "turn_0" }),
    });
    await expect(startSuccessorStep(startInput())).resolves.toEqual({ kind: "not-idle" });
    expect(startWorkflowOnDeploymentMock).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, "default"] as const)(
    "starts a version 3 successor on the original stream with retention=%s",
    async (retention) => {
      const chunks: Uint8Array[] = [];
      const sessionWritable = new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(chunk);
        },
      });
      getRunMock.mockReturnValue({ getWritable: () => new WritableStream<Uint8Array>() });
      startWorkflowOnDeploymentMock.mockResolvedValue({ runId: "owner-2" });
      const input = { ...startInput(), sessionWritable };
      const checkpoint = { ...input.checkpoint, retention };

      await expect(startSuccessorStep({ ...input, checkpoint })).resolves.toEqual({
        kind: "started",
        runId: "owner-2",
      });

      const forwarded = startWorkflowOnDeploymentMock.mock.calls[0]![1][0].sessionWritable;
      const writer = forwarded.getWriter();
      await writer.write(new Uint8Array([1, 2, 3]));
      writer.releaseLock();
      expect(chunks).toEqual([new Uint8Array([1, 2, 3])]);
      expect(startWorkflowOnDeploymentMock).toHaveBeenCalledWith(
        expect.objectContaining({ workflowId: expect.stringContaining("workflowEntry") }),
        [
          {
            activationToken: "owner-1:handoff:0",
            attemptKey: "owner-1:0",
            checkpoint,
            delivery: input.delivery,
            handoffVersion: 3,
            hookTokens: input.hookTokens,
            kind: "handoff",
            leaseClaimedAtStart: false,
            ownerDeploymentId: "deployment-b",
            sessionWritable,
            sessionId: "anchor-1",
            sourceEveVersion: resolveInstalledPackageInfo().version,
            sourceRunId: "owner-1",
          },
        ],
        "deployment-b",
        {
          attributes: {
            "$eve.direct_reply": "1",
            "$eve.prewarm": "1",
            "$eve.session": "anchor-1",
          },
          ...(retention !== undefined && { experimental_retention: retention }),
        },
      );
    },
  );

  it("omits atomic start hook and $eve.handoff_portal on cross-deployment fallback starts for rolling-upgrade compatibility", async () => {
    getWorldMock.mockResolvedValue({
      capabilities: {
        atomicStartHook: { active: true },
        hookForceClaim: true,
        hookRetention: { active: true },
      },
      getDeploymentId: async () => "deployment-a",
    });
    startWorkflowOnDeploymentMock.mockResolvedValue({ runId: "owner-2" });

    await expect(startSuccessorStep(startInput())).resolves.toEqual({
      kind: "started",
      runId: "owner-2",
    });

    const startOptions = startWorkflowOnDeploymentMock.mock.calls[0]![3] as {
      readonly attributes: Record<string, string>;
      readonly hook?: unknown;
    };
    expect(startWorkflowOnDeploymentMock.mock.calls[0]![1][0]).toMatchObject({
      leaseClaimedAtStart: false,
    });
    expect(startOptions.hook).toBeUndefined();
    expect(startOptions.attributes["$eve.handoff_portal"]).toBeUndefined();
  });

  it("claims the attempt lease atomically and stamps $eve.handoff_portal on same-deployment handoffs", async () => {
    getWorldMock.mockResolvedValue({
      capabilities: {
        atomicStartHook: { active: true },
        hookForceClaim: true,
        hookRetention: { active: true },
      },
      getDeploymentId: async () => "deployment-b",
    });
    startWorkflowOnDeploymentMock.mockResolvedValue({ runId: "owner-2" });

    await expect(startSuccessorStep(startInput())).resolves.toEqual({
      kind: "started",
      runId: "owner-2",
    });

    expect(startWorkflowOnDeploymentMock).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ leaseClaimedAtStart: true })],
      "deployment-b",
      expect.objectContaining({
        attributes: expect.objectContaining({ "$eve.handoff_portal": "1" }),
        hook: { minRetention: "7d", token: "eve:handoff:lease:owner-1:0" },
      }),
    );
  });

  it.each([
    ["owner-2", { kind: "started", runId: "owner-2" }],
    ["owner-1", { kind: "not-idle" }],
  ] as const)(
    "maps a same-deployment atomic start HookConflictError for %s",
    async (conflictingRunId, expected) => {
      getWorldMock.mockResolvedValue({
        capabilities: {
          atomicStartHook: { active: true },
          hookForceClaim: true,
          hookRetention: { active: true },
        },
        getDeploymentId: async () => "deployment-b",
      });
      startWorkflowOnDeploymentMock.mockRejectedValue(
        new HookConflictError("eve:handoff:lease:owner-1:0", conflictingRunId),
      );

      await expect(startSuccessorStep(startInput())).resolves.toEqual(expected);
    },
  );

  it("falls back to non-atomic start when same-deployment start({ hook }) is refused pre-admission", async () => {
    getWorldMock.mockResolvedValue({
      capabilities: {
        atomicStartHook: { active: true },
        hookForceClaim: true,
        hookRetention: { active: true },
      },
      getDeploymentId: async () => "deployment-b",
    });
    startWorkflowOnDeploymentMock
      .mockRejectedValueOnce(
        new WorkflowWorldError(
          "start({ hook }) requires the target deployment (deployment-b) to support atomic start Hooks. No run was created.",
          { code: "WORLD_CONTRACT_ERROR" },
        ),
      )
      .mockResolvedValueOnce({ runId: "owner-2" });

    await expect(startSuccessorStep(startInput())).resolves.toEqual({
      kind: "started",
      runId: "owner-2",
    });

    expect(startWorkflowOnDeploymentMock).toHaveBeenCalledTimes(2);
    expect(startWorkflowOnDeploymentMock.mock.calls[1]![1][0]).toMatchObject({
      leaseClaimedAtStart: false,
    });
    expect(startWorkflowOnDeploymentMock.mock.calls[1]![3]).not.toHaveProperty("hook");
  });

  it("aborts a mismatched portal in parallel while starting the fallback successor", async () => {
    const portal = createPortalHandle();
    resumeHookMock.mockResolvedValue({});
    startWorkflowOnDeploymentMock.mockResolvedValue({ runId: "owner-2" });

    await expect(startSuccessorStep({ ...startInput(), abortPortal: portal })).resolves.toEqual({
      kind: "started",
      runId: "owner-2",
    });

    expect(resumeHookMock).toHaveBeenCalledWith(portal, { kind: "abort" });
  });

  function startInput(): SuccessorStartInput & {
    readonly delivery: { readonly kind: "deliver"; readonly payloads: { message: string }[] };
  } {
    return {
      activationToken: "owner-1:handoff:0",
      anchorRunId: "anchor-1",
      attemptKey: "owner-1:0",
      checkpoint: createCheckpoint(),
      delivery: { kind: "deliver", payloads: [{ message: "hello" }] },
      hookTokens: ["eve:session:anchor-1:inbox", "http:alias"],
      sessionWritable: new WritableStream<Uint8Array>(),
      sourceRunId: "owner-1",
      targetDeploymentId: "deployment-b",
    };
  }
});

describe("deliverHandoffPortalStep & abortHandoffPortalStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getWorldMock.mockResolvedValue({ name: "mock-world" });
    readDurableSessionMock.mockReturnValue({ state: undefined });
  });

  it("delivers the transfer message to the portal handle", async () => {
    const portal = createPortalHandle();
    resumeHookMock.mockResolvedValue({});
    const sessionWritable = new WritableStream<Uint8Array>();

    await expect(
      deliverHandoffPortalStep({
        activationToken: "owner-1:handoff:0",
        anchorRunId: "anchor-1",
        attemptKey: "owner-1:0",
        checkpoint: createCheckpoint(),
        delivery: { kind: "deliver", payloads: [{ message: "hello" }] },
        hookTokens: ["eve:session:anchor-1:inbox"],
        portal,
        sessionWritable,
        sourceRunId: "owner-1",
      }),
    ).resolves.toEqual({ kind: "delivered", runId: portal.runId });

    expect(resumeHookMock).toHaveBeenCalledWith(
      portal,
      expect.objectContaining({
        activationToken: "owner-1:handoff:0",
        attemptKey: "owner-1:0",
        handoffVersion: 3,
        kind: "transfer",
        sessionId: "anchor-1",
        sourceEveVersion: resolveInstalledPackageInfo().version,
        sourceRunId: "owner-1",
      }),
    );
  });

  it("retries a transient HookNotFoundError on a brand-new portal and succeeds when it appears", async () => {
    const portal = { ...createPortalHandle(), createdAt: new Date() };
    resumeHookMock
      .mockRejectedValueOnce(new HookNotFoundError(portal.token))
      .mockResolvedValueOnce({});

    await expect(
      deliverHandoffPortalStep({
        activationToken: "owner-1:handoff:0",
        anchorRunId: "anchor-1",
        attemptKey: "owner-1:0",
        checkpoint: createCheckpoint(),
        delivery: { kind: "deliver", payloads: [{ message: "hello" }] },
        hookTokens: ["eve:session:anchor-1:inbox"],
        portal,
        sessionWritable: new WritableStream<Uint8Array>(),
        sourceRunId: "owner-1",
      }),
    ).resolves.toEqual({ kind: "delivered", runId: portal.runId });

    expect(resumeHookMock).toHaveBeenCalledTimes(2);
  });

  it("returns portal-gone when the portal hook has already expired or ended", async () => {
    const portal = createPortalHandle();
    resumeHookMock.mockRejectedValue(new HookNotFoundError(portal.token));

    await expect(
      deliverHandoffPortalStep({
        activationToken: "owner-1:handoff:0",
        anchorRunId: "anchor-1",
        attemptKey: "owner-1:0",
        checkpoint: createCheckpoint(),
        delivery: { kind: "deliver", payloads: [{ message: "hello" }] },
        hookTokens: ["eve:session:anchor-1:inbox"],
        portal,
        sessionWritable: new WritableStream<Uint8Array>(),
        sourceRunId: "owner-1",
      }),
    ).resolves.toEqual({ kind: "portal-gone" });
  });

  it("ignores HookNotFoundError when aborting an already-closed portal", async () => {
    const portal = createPortalHandle();
    resumeHookMock.mockRejectedValue(new HookNotFoundError(portal.token));
    await expect(abortHandoffPortalStep({ portal })).resolves.toBeUndefined();
    expect(cancelRunMock).not.toHaveBeenCalled();
  });

  it("falls back to cancelling the portal run when resumeHook abort fails", async () => {
    const world = { name: "mock-world" };
    getWorldMock.mockResolvedValue(world);
    const portal = createPortalHandle();
    resumeHookMock.mockRejectedValue(new Error("resume failed"));
    cancelRunMock.mockResolvedValue(undefined);

    await expect(abortHandoffPortalStep({ portal })).resolves.toBeUndefined();
    expect(cancelRunMock).toHaveBeenCalledWith(world, portal.runId, {
      cancelReason: "Handoff portal aborted",
    });
  });
});

describe("signalSessionOwnerActivationStep", () => {
  it("treats an owner that already settled the attempt as told", async () => {
    resumeHookMock.mockRejectedValue(new HookNotFoundError("owner-1:handoff:0"));
    await expect(
      signalSessionOwnerActivationStep({
        activation: { error: "boot failed", kind: "failed", payloads: [] },
        token: "owner-1:handoff:0",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("signalSessionAnchorStep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getWorldMock.mockResolvedValue({});
  });

  function runKeyError(reason: string) {
    return Object.assign(
      new Error(
        `Failed to fetch run key for wrun_anchor (deployment dpl_old): HTTP 404 Not Found — {"error":{"code":"not_found","message":"${reason}"}}`,
      ),
      { name: "RunKeyFetchError", status: 404 },
    );
  }

  it("cancels the anchor derived from token when resumeHook hits a deleted deployment without sessionId", async () => {
    const world = { name: "mock-world" };
    getWorldMock.mockResolvedValue(world);
    resumeHookMock.mockRejectedValue(runKeyError("Deployment not found."));
    cancelRunMock.mockResolvedValue(undefined);

    await expect(
      signalSessionAnchorStep({
        result: { output: "" },
        token: "wrun_anchor:anchor",
      }),
    ).resolves.toBeUndefined();

    expect(cancelRunMock).toHaveBeenCalledWith(world, "wrun_anchor", {
      cancelReason: "Session ended: its deployment was retired",
    });
  });

  it("cancels a sealed-box anchor whose encryption key returns Deployment not found", async () => {
    const world = {
      getEncryptionKeyForRun: vi.fn().mockRejectedValue(runKeyError("Deployment not found.")),
    };
    getWorldMock.mockResolvedValue(world);
    resumeHookMock.mockResolvedValue({
      resumeContext: { deploymentId: "dpl_old" },
      runId: "wrun_anchor",
    });
    cancelRunMock.mockRejectedValue(
      Object.assign(new Error("already cancelled"), { name: "EntityConflictError" }),
    );

    await expect(
      signalSessionAnchorStep({
        result: { output: "" },
        sessionId: "wrun_anchor",
        token: "wrun_anchor:anchor",
      }),
    ).resolves.toBeUndefined();

    expect(world.getEncryptionKeyForRun).toHaveBeenCalledWith("wrun_anchor", {
      deploymentId: "dpl_old",
    });
    expect(cancelRunMock).toHaveBeenCalledWith(world, "wrun_anchor", {
      cancelReason: "Session ended: its deployment was retired",
    });
  });

  it("rethrows non-deleted-deployment 404 errors from resumeHook", async () => {
    resumeHookMock.mockRejectedValue(runKeyError("Project not found."));

    await expect(
      signalSessionAnchorStep({
        result: { output: "" },
        sessionId: "wrun_anchor",
        token: "wrun_anchor:anchor",
      }),
    ).rejects.toThrow("Project not found.");
    expect(cancelRunMock).not.toHaveBeenCalled();
  });

  it("returns cleanly when the anchor hook is already gone", async () => {
    resumeHookMock.mockRejectedValue(new HookNotFoundError("wrun_anchor:anchor"));

    await expect(
      signalSessionAnchorStep({
        result: { output: "" },
        sessionId: "wrun_anchor",
        token: "wrun_anchor:anchor",
      }),
    ).resolves.toBeUndefined();
    expect(cancelRunMock).not.toHaveBeenCalled();
  });

  it("falls back to world.runs.get for deploymentId and hook.runId when resumeContext and sessionId are absent", async () => {
    const world = {
      getEncryptionKeyForRun: vi.fn().mockRejectedValue(runKeyError("Deployment not found.")),
      runs: {
        get: vi.fn().mockResolvedValue({ deploymentId: "dpl_from_run", runId: "wrun_anchor" }),
      },
    };
    getWorldMock.mockResolvedValue(world);
    resumeHookMock.mockResolvedValue({ runId: "wrun_anchor" });
    cancelRunMock.mockResolvedValue(undefined);

    await expect(
      signalSessionAnchorStep({
        result: { output: "" },
        token: "custom-anchor-token",
      }),
    ).resolves.toBeUndefined();

    expect(world.runs.get).toHaveBeenCalledWith("wrun_anchor", { resolveData: "none" });
    expect(world.getEncryptionKeyForRun).toHaveBeenCalledWith("wrun_anchor", {
      deploymentId: "dpl_from_run",
    });
    expect(cancelRunMock).toHaveBeenCalledWith(world, "wrun_anchor", {
      cancelReason: "Session ended: its deployment was retired",
    });
  });
});

const NO_ADDRESSES = { hookTokens: [], runId: "run-a" };

function validate(checkpoint: SessionCheckpoint) {
  return prepareSuccessorStep({
    migration: { kind: "current", checkpoint },
    sessionId: "session-1",
    source: NO_ADDRESSES,
  });
}

function createPortalHandle(): HandoffPortalHookHandle {
  return {
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    environment: "preview",
    hookId: "hook_portal_1",
    isWebhook: false,
    ownerId: "team_test",
    projectId: "prj_test",
    resumeContext: {
      deploymentId: "deployment-b",
      encryptionPublicKey: "pub-key",
      workflowName: "workflow//eve//workflowEntry",
    },
    runId: "wrun_portal_1",
    token: "eve:handoff:portal:test-1",
  };
}

function createCheckpoint(): SessionCheckpoint {
  return {
    admittedDeliveryKeys: [],
    version: SESSION_CHECKPOINT_VERSION,
    history: [],
    sessionTimeoutMs: false,
    serializedContext: {},
    sessionState: createTestSessionState({
      continuationToken: "channel:current",
      hasProxyInputRequests: false,
      sessionId: "session-1",
    }),
  };
}
