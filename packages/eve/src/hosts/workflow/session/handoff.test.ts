import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliverHookPayload } from "#channel/types.js";
import { createTestSessionState } from "#testing/session-state.js";
import { SessionHandoff, type SessionOwnerActivation } from "#hosts/workflow/session/handoff.js";
import type { HandoffPortalDescriptor } from "#execution/session/entry-input.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import type { TurnSelection } from "#execution/session/input-queue.js";
import type { SessionInboxHandle, SessionInboxPayload } from "#execution/session-inbox/inbox.js";

const abortHandoffPortalStepMock = vi.fn();
const deliverHandoffPortalStepMock = vi.fn();
const reportSessionHandoffRetainedStepMock = vi.fn();
const sendSessionHandoverPartStepMock = vi.fn();
const reportHandoverPartStuckStepMock = vi.fn();
const startSuccessorStepMock = vi.fn();
const createHookMock = vi.fn();
const sleepMock = vi.fn();

const abandonHandoverIfRunEndsMock = vi.fn();
let candidateEnded = Promise.withResolvers<void>();
const arrivals: (() => void)[] = [];
let now = 0;
const watchedRuns: string[] = [];
const endedRuns = new Set<string>();

vi.mock("#hosts/workflow/session/handoff-steps.js", () => ({
  abortHandoffPortalStep: (...args: unknown[]) => abortHandoffPortalStepMock(...args),
  deliverHandoffPortalStep: (...args: unknown[]) => deliverHandoffPortalStepMock(...args),
  hasRunEndedStep: async (input: { runId: string }) => endedRuns.has(input.runId),
  reportHandoverPartStuckStep: (...args: unknown[]) => reportHandoverPartStuckStepMock(...args),
  reportSessionHandoffRetainedStep: (...args: unknown[]) =>
    reportSessionHandoffRetainedStepMock(...args),
  reportSessionTakenOverOutsideAttemptStep: vi.fn(async () => {}),
  sendSessionHandoverPartStep: (...args: unknown[]) => sendSessionHandoverPartStepMock(...args),
  startSuccessorStep: (...args: unknown[]) => startSuccessorStepMock(...args),
}));
vi.mock("#hosts/workflow/session/run-watch.js", () => ({
  abandonHandoverIfRunEnds: (...args: unknown[]) => abandonHandoverIfRunEndsMock(...args),
  watchRunEnd: (runId: string) => {
    watchedRuns.push(runId);
    return { ended: candidateEnded.promise, stop: () => {} };
  },
}));
vi.mock("@workflow/core", () => ({
  createHook: (...args: unknown[]) => createHookMock(...args),
  getWorkflowMetadata: () => ({ workflowRunId: "owner-1" }),
  sleep: (...args: unknown[]) => sleepMock(...args),
}));

beforeEach(() => {
  sendSessionHandoverPartStepMock.mockResolvedValue("delivered");
  sleepMock.mockResolvedValue(undefined);
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.resetAllMocks();
  candidateEnded = Promise.withResolvers<void>();
  arrivals.length = 0;
  now = 0;
  vi.restoreAllMocks();
  watchedRuns.length = 0;
  endedRuns.clear();
});

const STARTED = { kind: "started", runId: "candidate-1" } as const;

const TOKENS = ["eve:session:session-1:inbox", "channel:current"];

describe("SessionHandoff", () => {
  it("hands over what it accepted once the successor takes over every hook", async () => {
    const accepted: SessionInboxPayload[] = [
      { kind: "send", payload: { message: "Bob writes during the move." } },
    ];
    const inbox = createInbox({ takenOver: true, unread: accepted });
    const handoff = createHandoff(inbox);
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const trigger = selection("deployment-b");
    const history = [
      { content: "Alice asks for the status.", kind: "user" as const, role: "user" as const },
    ];

    await expect(handoff.tryTransfer(trigger, { ...state(), history })).resolves.toEqual({
      kind: "transferred",
    });
    expect(startSuccessorStepMock).toHaveBeenCalledWith({
      activationToken: "owner-1:handoff:0",
      anchorRunId: "session-1",
      attemptKey: "owner-1:0",
      checkpoint: expect.objectContaining({
        history,
        sessionTimeoutMs: 60_000,
        version: SESSION_CHECKPOINT_VERSION,
      }),
      delivery: trigger.delivery,
      hookTokens: TOKENS,
      sessionWritable: expect.any(WritableStream),
      sourceRunId: "owner-1",
      targetDeploymentId: "deployment-b",
    });
    expect(sendSessionHandoverPartStepMock.mock.calls.map(([call]) => call)).toEqual([
      {
        bufferedPayloadCount: 1,
        part: { attemptKey: "owner-1:0", index: 0, payloads: accepted },
        sessionId: "session-1",
      },
      {
        bufferedPayloadCount: 1,
        part: { attemptKey: "owner-1:0", final: true, index: 1, payloads: [] },
        sessionId: "session-1",
      },
    ]);
    expect(inbox.claimSessionHooks).not.toHaveBeenCalled();
    await expect(handoff.awaitAnchoredResult()).resolves.toEqual({ output: "done" });
  });

  it.each([
    ["same-deployment", "deployment-a"],
    ["missing-deployment", "latest"],
  ] as const)("retains ownership for %s", async (reason, deployment) => {
    installActivation();
    const handoff = createHandoff(createInbox());
    await expect(handoff.tryTransfer(selection(deployment), state())).resolves.toEqual({
      kind: "retained",
      reason,
    });
    expect(startSuccessorStepMock).not.toHaveBeenCalled();
  });

  it("moves a compacted session to a parked successor on this deployment", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);

    await expect(
      createHandoff(createInbox({ takenOver: true })).tryCompactionTransfer(state()),
    ).resolves.toEqual({ kind: "transferred" });
    const [start] = startSuccessorStepMock.mock.calls[0] as [Record<string, unknown>];
    expect(start).toMatchObject({
      reason: "compaction",
      targetDeploymentId: "deployment-a",
    });
    expect(start).not.toHaveProperty("delivery");
  });

  it.each([
    ["the selection was not a lone fresh delivery", { handoffEligible: false }, {}],
    ["a previous attempt's handover has not arrived", {}, { awaitingHandover: true }],
  ] as const)("stays busy when %s", async (_name, selected, inboxState) => {
    installActivation();
    await expect(
      createHandoff(createInbox(inboxState)).tryTransfer(
        { ...selection("deployment-b"), ...selected },
        state(),
      ),
    ).resolves.toEqual({ kind: "retained", reason: "busy" });
    expect(startSuccessorStepMock).not.toHaveBeenCalled();
  });

  it("retains ownership when durable state still holds work", async () => {
    const inbox = createInbox();
    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), {
        ...state(),
        sessionState: createTestSessionState(
          { sessionId: "session-1" },
          { sequence: 0, turnId: "turn_0" },
        ),
      }),
    ).resolves.toEqual({ kind: "retained", reason: "not-idle" });
    expect(startSuccessorStepMock).not.toHaveBeenCalled();
  });

  it("retains ownership without a handover when the start step finds work", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue({ kind: "not-idle" });
    const inbox = createInbox();
    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "retained", reason: "not-idle" });
    expect(sendSessionHandoverPartStepMock).not.toHaveBeenCalled();
    expect(created.find((hook) => hook.token === "owner-1:handoff:0")?.dispose).toHaveBeenCalled();
  });

  it("still hands over once the successor took over when the start step failed after creating it", async () => {
    const inbox = createInbox({ takenOver: true });
    installActivation();
    leaseHolder = "candidate-1";
    startSuccessorStepMock.mockRejectedValue(new Error("start response lost"));

    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "transferred" });
    expect(sendSessionHandoverPartStepMock).toHaveBeenCalledOnce();
  });

  it("retains the session when it wins the lease of an attempt whose start step failed", async () => {
    const inbox = createInbox({ takenOver: true });
    installActivation();
    startSuccessorStepMock.mockRejectedValue(new Error("deployment unreachable"));

    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(created.map((hook) => hook.token)).toContain("eve:handoff:lease:owner-1:0");
    expect(sendSessionHandoverPartStepMock).not.toHaveBeenCalled();
  });

  it("fences at the deadline once one early message waits, and watches a live lease holder", async () => {
    let pending = false;
    const inbox = createInbox({ hasPending: () => pending });
    const deadline = Promise.withResolvers<void>();
    sleepMock.mockReturnValueOnce(deadline.promise);
    installActivation();
    leaseHolder = "candidate-1";
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const outcome = createHandoff(inbox).tryTransfer(selection("deployment-b"), state());

    await vi.waitFor(() => expect(arrivals).toHaveLength(1));
    expect(sleepMock).not.toHaveBeenCalled();
    now = 60_000;
    pending = true;
    arrivals.shift()!();
    await vi.waitFor(() => expect(sleepMock).toHaveBeenCalledWith(4 * 60_000));
    expect(created.map((hook) => hook.token)).not.toContain("eve:handoff:lease:owner-1:0");

    deadline.resolve();
    await vi.waitFor(() => expect(watchedRuns).toEqual(["candidate-1"]));
    expect(reportSessionHandoffRetainedStepMock).not.toHaveBeenCalled();
    endedRuns.add("candidate-1");
    candidateEnded.resolve();

    await expect(outcome).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(inbox.claimSessionHooks).toHaveBeenCalledWith(["channel:current"], { force: true });
    expect(inbox.claimSessionHook).toHaveBeenCalledWith("eve:session:session-1:inbox", {
      force: true,
    });
  });

  it("arms the boot deadline and reclaims hooks when a candidate takes an alias then stalls", async () => {
    const deadline = Promise.withResolvers<void>();
    const claimedTokens = [...TOKENS];
    sleepMock.mockReturnValueOnce(deadline.promise);
    const inbox = createInbox({ claimedTokens });
    installActivation();
    leaseHolder = "candidate-1";
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const outcome = createHandoff(inbox).tryTransfer(selection("deployment-b"), state());

    await vi.waitFor(() => expect(arrivals).toHaveLength(1));
    expect(sleepMock).not.toHaveBeenCalled();
    now = 30_000;
    claimedTokens.splice(1, 1);
    arrivals.shift()!();
    await vi.waitFor(() => expect(sleepMock).toHaveBeenCalledWith(5 * 60_000 - 30_000));

    deadline.resolve();
    await vi.waitFor(() => expect(watchedRuns).toEqual(["candidate-1"]));
    endedRuns.add("candidate-1");
    candidateEnded.resolve();

    await expect(outcome).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(inbox.claimSessionHooks).toHaveBeenCalledWith(["channel:current"], { force: true });
    expect(inbox.claimSessionHook).toHaveBeenCalledWith("eve:session:session-1:inbox", {
      force: true,
    });
  });

  it("counts input accepted during the start step and wins the lease from a candidate that never boots", async () => {
    const inbox = createInbox({ hasPending: () => true });
    installActivation();
    startSuccessorStepMock.mockImplementation(async () => {
      now = 30_000;
      return STARTED;
    });

    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(sleepMock).toHaveBeenCalledWith(5 * 60_000 - 30_000);
    const lease = created.find((hook) => hook.token === "eve:handoff:lease:owner-1:0");
    expect(lease?.dispose).not.toHaveBeenCalled();
    expect(watchedRuns).toEqual([]);
    expect(inbox.claimSessionHooks).not.toHaveBeenCalled();
  });

  it("keeps waiting for the lease winner when a duplicate candidate reports a failure", async () => {
    const takeover = Promise.withResolvers<void>();
    const inbox = createInbox({ whenTakenOver: takeover.promise });
    installActivation({
      error: new Error("lost the race to prepare"),
      kind: "failed",
      payloads: [],
      runId: "candidate-2",
    });
    leaseHolder = "candidate-1";
    startSuccessorStepMock.mockResolvedValue({ kind: "started", runId: "candidate-2" });
    const outcome = createHandoff(inbox).tryTransfer(selection("deployment-b"), state());

    await vi.waitFor(() => expect(watchedRuns).toEqual(["candidate-1"]));
    expect(reportSessionHandoffRetainedStepMock).not.toHaveBeenCalled();
    expect(inbox.claimSessionHooks).not.toHaveBeenCalled();
    expect(sleepMock).not.toHaveBeenCalled();
    takeover.resolve();

    await expect(outcome).resolves.toEqual({ kind: "transferred" });
  });

  it("retains on the verdict of the candidate that holds the lease", async () => {
    installActivation({
      error: new Error("could not read state"),
      kind: "failed",
      payloads: [],
      runId: "candidate-1",
    });
    leaseHolder = "candidate-1";
    startSuccessorStepMock.mockResolvedValue(STARTED);

    const inbox = createInbox();
    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(watchedRuns).toEqual([]);
    expect(inbox.claimSessionHooks).not.toHaveBeenCalled();
  });

  it("retries every handover part until it is delivered, in order", async () => {
    const accepted: SessionInboxPayload[] = [
      { kind: "send", payload: { message: "Bob's first note." } },
      { kind: "send", payload: { message: "Bob's second note." } },
    ];
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    sendSessionHandoverPartStepMock
      .mockRejectedValueOnce(new Error("store unavailable"))
      .mockRejectedValueOnce(new Error("store unavailable"))
      .mockResolvedValueOnce("delivered")
      .mockResolvedValueOnce("delivered")
      .mockRejectedValueOnce(new Error("store unavailable"))
      .mockResolvedValueOnce("delivered");

    await expect(
      createHandoff(createInbox({ takenOver: true, unread: accepted })).tryTransfer(
        selection("deployment-b"),
        state(),
      ),
    ).resolves.toEqual({ kind: "transferred" });
    expect(sendSessionHandoverPartStepMock.mock.calls.map(([call]) => call.part.index)).toEqual([
      0, 0, 0, 1, 2, 2,
    ]);
    expect(sleepMock.mock.calls).toEqual([[1000], [2000], [1000]]);
  });

  it("reports a part that keeps failing once, and keeps retrying it", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    reportHandoverPartStuckStepMock.mockResolvedValue(undefined);
    for (let failure = 0; failure < 6; failure++)
      sendSessionHandoverPartStepMock.mockRejectedValueOnce(new Error("store unavailable"));
    sendSessionHandoverPartStepMock.mockResolvedValue("delivered");

    await expect(
      createHandoff(createInbox({ takenOver: true })).tryTransfer(
        selection("deployment-b"),
        state(),
      ),
    ).resolves.toEqual({ kind: "transferred" });
    expect(sendSessionHandoverPartStepMock).toHaveBeenCalledTimes(7);
    expect(reportHandoverPartStuckStepMock.mock.calls).toEqual([
      [
        {
          attemptKey: "owner-1:0",
          error: "store unavailable",
          failures: 5,
          index: 0,
          sessionId: "session-1",
        },
      ],
    ]);
  });

  it("stops sending once the session has ended", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    sendSessionHandoverPartStepMock.mockResolvedValue("session-ended");
    const unread: SessionInboxPayload[] = [
      { kind: "send", payload: { message: "Bob's note." } },
      { kind: "send", payload: { message: "Bob's follow-up." } },
    ];

    await expect(
      createHandoff(createInbox({ takenOver: true, unread })).tryTransfer(
        selection("deployment-b"),
        state(),
      ),
    ).resolves.toEqual({ kind: "transferred" });
    expect(sendSessionHandoverPartStepMock).toHaveBeenCalledOnce();
  });

  it("remembers an incompatible target for the rest of the owner run", async () => {
    const inbox = createInbox();
    installActivation({ kind: "incompatible", payloads: [], reason: "checkpoint-version" });
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const handoff = createHandoff(inbox);

    await expect(handoff.tryTransfer(selection("deployment-b"), state())).resolves.toEqual({
      kind: "retained",
      reason: "checkpoint-incompatible",
    });
    await expect(handoff.tryTransfer(selection("deployment-b"), state())).resolves.toEqual({
      kind: "retained",
      reason: "known-incompatible",
    });
    expect(startSuccessorStepMock).toHaveBeenCalledOnce();
    expect(inbox.claimSessionHooks).not.toHaveBeenCalled();
    expect(reportSessionHandoffRetainedStepMock.mock.calls.map(([report]) => report)).toEqual([
      expect.objectContaining({
        reason: "checkpoint-incompatible",
        targetDeploymentId: "deployment-b",
      }),
    ]);
  });

  it("stops attempting for the owner's lifetime on a World that cannot force-claim hooks", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue({ kind: "unsupported" });
    const handoff = createHandoff(createInbox());

    await expect(handoff.tryTransfer(selection("deployment-b"), state())).resolves.toEqual({
      kind: "retained",
      reason: "unsupported-world",
    });
    await expect(handoff.tryCompactionTransfer(state())).resolves.toEqual({
      kind: "retained",
      reason: "unsupported-world",
    });
    expect(startSuccessorStepMock).toHaveBeenCalledTimes(1);
    expect(reportSessionHandoffRetainedStepMock).not.toHaveBeenCalled();
  });

  it("attempts again on every turn after a generic activation failure", async () => {
    const failure = {
      error: new Error("unsupported checkpoint"),
      kind: "failed",
      payloads: [],
    } as const;
    installActivation(failure, failure);
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const handoff = createHandoff(createInbox());

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(handoff.tryTransfer(selection("deployment-b"), state())).resolves.toEqual({
        kind: "retained",
        reason: "activation-failed",
      });
    }
    expect(startSuccessorStepMock).toHaveBeenCalledTimes(2);
    expect(reportSessionHandoffRetainedStepMock).toHaveBeenCalledWith(
      expect.objectContaining({ error: "unsupported checkpoint", reason: "activation-failed" }),
    );
  });

  it("pre-creates anchor and activation hooks when idle, reuses them on transfer, and disposes unused hooks", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const handoff = createHandoff(createInbox({ takenOver: true }));

    handoff.prepareWhenIdle();
    handoff.prepareWhenIdle();
    expect(created.map((hook) => hook.token)).toEqual(["session-1:anchor", "owner-1:handoff:0"]);

    await expect(handoff.tryTransfer(selection("deployment-b"), state())).resolves.toEqual({
      kind: "transferred",
    });
    expect(created.map((hook) => hook.token)).toEqual(["session-1:anchor", "owner-1:handoff:0"]);

    handoff.prepareWhenIdle();
    const unused = created.find((hook) => hook.token === "owner-1:handoff:1");
    expect(unused).toBeDefined();
    await handoff.disposeAnchor();
    expect(unused?.dispose).toHaveBeenCalledOnce();
  });

  it("does not arm the 5-minute boot deadline timer when takeover already completed", async () => {
    installActivation();
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const inbox = createInbox({
      claimedTokens: [],
      hasPending: () => true,
      takenOver: true,
      takenOverNow: true,
    });

    await expect(
      createHandoff(inbox).tryTransfer(selection("deployment-b"), state()),
    ).resolves.toEqual({ kind: "transferred" });
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("transfers via deliverHandoffPortalStep and strips handoffPortal from the forwarded delivery", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-b");
    deliverHandoffPortalStepMock.mockResolvedValue({ kind: "delivered", runId: portal.hook.runId });
    const inbox = createInbox({ takenOver: true });
    const handoff = createHandoff(inbox);

    await expect(handoff.tryTransfer(selection("deployment-b", portal), state())).resolves.toEqual({
      kind: "transferred",
    });

    expect(deliverHandoffPortalStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activationToken: "owner-1:handoff:0",
        attemptKey: "owner-1:0",
        portal: portal.hook,
      }),
    );
    expect(deliverHandoffPortalStepMock.mock.calls[0]![0].delivery).not.toHaveProperty(
      "handoffPortal",
    );
    expect(startSuccessorStepMock).not.toHaveBeenCalled();
    expect(handoff.takeUnusedPortals()).toEqual([]);
  });

  it("falls back to startSuccessorStep with abortPortal when the portal reports portal-gone", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-b");
    deliverHandoffPortalStepMock.mockResolvedValue({ kind: "portal-gone" });
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const handoff = createHandoff(createInbox({ takenOver: true }));

    await expect(handoff.tryTransfer(selection("deployment-b", portal), state())).resolves.toEqual({
      kind: "transferred",
    });

    expect(startSuccessorStepMock).toHaveBeenCalledWith(
      expect.objectContaining({ abortPortal: portal.hook }),
    );
  });

  it("aborts a portal whose retention does not match the checkpoint and falls back to startSuccessorStep", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-b", 0);
    startSuccessorStepMock.mockResolvedValue(STARTED);
    const handoff = createHandoff(createInbox({ takenOver: true }));

    await expect(handoff.tryTransfer(selection("deployment-b", portal), state())).resolves.toEqual({
      kind: "transferred",
    });

    expect(deliverHandoffPortalStepMock).not.toHaveBeenCalled();
    expect(startSuccessorStepMock).toHaveBeenCalledWith(
      expect.objectContaining({ abortPortal: portal.hook }),
    );
  });

  it("records unused portals for off-critical-path cleanup when ownership is retained", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-a");
    const handoff = createHandoff(createInbox());

    await expect(handoff.tryTransfer(selection("deployment-a", portal), state())).resolves.toEqual({
      kind: "retained",
      reason: "same-deployment",
    });

    expect(handoff.takeUnusedPortals()).toEqual([portal.hook]);
    expect(handoff.takeUnusedPortals()).toEqual([]);
  });

  it("keeps the boot deadline armed and retries portal abort on ambiguous deliverHandoffPortalStep errors", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-b");
    deliverHandoffPortalStepMock.mockRejectedValue(new Error("delivery timed out"));
    abortHandoffPortalStepMock.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      endedRuns.add(portal.hook.runId);
    });
    const deadline = Promise.withResolvers<void>();
    sleepMock.mockReturnValueOnce(deadline.promise);
    const inbox = createInbox();

    const outcome = createHandoff(inbox).tryTransfer(selection("deployment-b", portal), state());
    await vi.waitFor(() => expect(sleepMock).toHaveBeenCalledOnce());
    expect(watchedRuns).toEqual([portal.hook.runId]);

    deadline.resolve();
    await expect(outcome).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(abortHandoffPortalStepMock).toHaveBeenCalledTimes(2);
    expect(inbox.claimSessionHooks).toHaveBeenCalledWith(["channel:current"], { force: true });
    expect(inbox.claimSessionHook).toHaveBeenCalledWith("eve:session:session-1:inbox", {
      force: true,
    });
  });

  it("disposes preparedActivation on adoptTakeover and disposes anchor even if preparedActivation dispose fails", async () => {
    installActivation();
    const handoff = createHandoff(createInbox());
    handoff.prepareWhenIdle();
    const prepared = created.find((hook) => hook.token === "owner-1:handoff:0")!;

    await handoff.adoptTakeover();
    expect(prepared.dispose).toHaveBeenCalledOnce();

    handoff.prepareWhenIdle();
    const nextPrepared = created.find(
      (hook) => hook.token === "owner-1:handoff:0" && hook !== prepared,
    )!;
    const anchor = created.find((hook) => hook.token === "session-1:anchor")!;
    nextPrepared.dispose.mockRejectedValueOnce(new Error("dispose failed"));

    await expect(handoff.disposeAnchor()).rejects.toThrow("dispose failed");
    expect(anchor.dispose).toHaveBeenCalledOnce();
  });

  it("keeps portalUnconfirmed armed and schedules a retry when deadline abort fails", async () => {
    installActivation();
    const portal = portalDescriptor("deployment-b");
    deliverHandoffPortalStepMock.mockRejectedValue(new Error("delivery timed out"));
    abortHandoffPortalStepMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("cancel transiently failed"))
      .mockImplementationOnce(async () => {
        endedRuns.add(portal.hook.runId);
      });
    const firstDeadline = Promise.withResolvers<void>();
    const retryDeadline = Promise.withResolvers<void>();
    sleepMock.mockReturnValueOnce(firstDeadline.promise).mockReturnValueOnce(retryDeadline.promise);
    const inbox = createInbox();

    const outcome = createHandoff(inbox).tryTransfer(selection("deployment-b", portal), state());
    await vi.waitFor(() => expect(sleepMock).toHaveBeenCalledTimes(1));

    firstDeadline.resolve();
    await vi.waitFor(() => expect(sleepMock).toHaveBeenCalledTimes(2));
    expect(sleepMock).toHaveBeenLastCalledWith(10_000);

    retryDeadline.resolve();
    await expect(outcome).resolves.toEqual({ kind: "retained", reason: "activation-failed" });
    expect(abortHandoffPortalStepMock).toHaveBeenCalledTimes(3);
  });

  it("disposes a deferred portalHook off-critical-path in prepareWhenIdle and on disposeAnchor", async () => {
    installActivation();
    const disposePortalOnPark = vi.fn(async () => {});
    const parkedHandoff = createHandoff(createInbox(), disposePortalOnPark);
    parkedHandoff.prepareWhenIdle();
    parkedHandoff.prepareWhenIdle();
    expect(disposePortalOnPark).toHaveBeenCalledOnce();

    const disposePortalOnExit = vi.fn(async () => {});
    const exitingHandoff = createHandoff(createInbox(), disposePortalOnExit);
    await exitingHandoff.disposeAnchor();
    expect(disposePortalOnExit).toHaveBeenCalledOnce();
  });
});

const created: { token: string; dispose: ReturnType<typeof vi.fn> }[] = [];
let leaseHolder: string | undefined;

function installActivation(...verdicts: SessionOwnerActivation[]): void {
  created.length = 0;
  leaseHolder = undefined;
  const remaining = [...verdicts];
  createHookMock.mockImplementation((options: { token: string }) => {
    const isLease = options.token.startsWith("eve:handoff:lease:");
    const next = (): Promise<unknown> => {
      if (options.token.endsWith(":anchor")) return Promise.resolve({ output: "done" });
      const verdict = isLease ? undefined : remaining.shift();
      return verdict === undefined ? new Promise(() => {}) : Promise.resolve(verdict);
    };
    const conflict = isLease ? leaseHolder : undefined;
    const hook = {
      // oxlint-disable-next-line unicorn/no-thenable -- Workflow hooks are awaited for each payload.
      then: (...handlers: Parameters<Promise<unknown>["then"]>) => next().then(...handlers),
      dispose: vi.fn(),
      getConflict: vi.fn(async () => (conflict === undefined ? null : { runId: conflict })),
      token: options.token,
    };
    created.push(hook);
    return hook;
  });
}

function portalDescriptor(
  deploymentId: string,
  retention?: HandoffPortalDescriptor["retention"],
): HandoffPortalDescriptor {
  return {
    hook: {
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      environment: "preview",
      hookId: "hook_portal_1",
      isWebhook: false,
      ownerId: "team_test",
      projectId: "prj_test",
      resumeContext: {
        deploymentId,
        encryptionPublicKey: "pub-key",
        workflowName: "workflow//eve//workflowEntry",
      },
      runId: "wrun_portal_1",
      token: "eve:handoff:portal:1",
    },
    ...(retention !== undefined && { retention }),
  };
}

function delivery(
  acceptedDeploymentId: string,
  handoffPortal?: HandoffPortalDescriptor,
): DeliverHookPayload {
  return {
    deliveryMetadata:
      acceptedDeploymentId === "latest"
        ? undefined
        : [
            {
              acceptedDeploymentId,
              channelKind: "http",
              channelName: "http",
              deliveryId: `delivery-${acceptedDeploymentId}`,
              payloadIndex: 0,
            },
          ],
    ...(handoffPortal !== undefined && { handoffPortal }),
    kind: "deliver",
    payloads: [{ message: "hello" }],
  };
}

function selection(
  acceptedDeploymentId: string,
  handoffPortal?: HandoffPortalDescriptor,
): TurnSelection {
  return {
    delivery: delivery(acceptedDeploymentId, handoffPortal),
    handoffEligible: true,
    kind: "turn",
    sequences: [0],
  };
}

function state() {
  return {
    admittedDeliveryKeys: [],
    history: [],
    serializedContext: {},
    sessionState: createTestSessionState({
      continuationToken: "channel:current",
      sessionId: "session-1",
    }),
  };
}

function createHandoff(
  inbox: SessionInboxHandle,
  disposePortalHook?: () => Promise<void>,
): SessionHandoff {
  return new SessionHandoff({
    checkpoint: { sessionTimeoutMs: 60_000 },
    deploymentId: "deployment-a",
    ...(disposePortalHook !== undefined && { disposePortalHook }),
    inbox,
    isInitialOwner: true,
    sessionId: "session-1",
    sessionWritable: new WritableStream<Uint8Array>(),
  });
}

function createInbox(
  input: {
    readonly awaitingHandover?: boolean;
    readonly claimedTokens?: readonly string[];
    readonly takenOver?: boolean;
    readonly takenOverNow?: boolean;
    readonly unread?: SessionInboxPayload[];
    readonly whenTakenOver?: Promise<void>;
    readonly hasPending?: () => boolean;
  } = {},
): SessionInboxHandle {
  return {
    abandonHandover: vi.fn(),
    awaitingHandover: input.awaitingHandover ?? false,
    takenOver: input.takenOverNow ?? false,
    whenHandoverSettled: () => new Promise<void>(() => {}),
    claimSessionHook: vi.fn(async () => {}),
    claimSessionHooks: vi.fn(async () => {}),
    get claimedTokens() {
      return [...(input.claimedTokens ?? TOKENS)];
    },
    ownerRunId: () => "owner-1",
    takeLeading: () => [],
    dispose: vi.fn(async () => {}),
    drain: vi.fn(() => input.unread ?? []),
    hasPending: vi.fn(input.hasPending ?? (() => false)),
    whenPending: () => new Promise<void>(() => {}),
    whenArrival: () => new Promise<void>((resolve) => arrivals.push(resolve)),
    whenBlockedOnHandover: () => new Promise<void>(() => {}),
    whenTakenOver: () =>
      input.whenTakenOver ??
      (input.takenOver === true ? Promise.resolve() : new Promise<void>(() => {})),
    next: vi.fn(),
    onDelivery: vi.fn(() => () => {}),
    onInterrupt: vi.fn(() => () => {}),
    restore: vi.fn(),
  };
}
