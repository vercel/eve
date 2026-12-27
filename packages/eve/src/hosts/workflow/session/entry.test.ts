import { beforeEach, describe, expect, it, vi } from "vitest";

import { workflowEntry, workflowOwnerPorts } from "#hosts/workflow/session/entry.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import { createSessionInbox } from "#execution/session-inbox/inbox.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import { createTestSessionState } from "#testing/session-state.js";
import { prepareSuccessorStep } from "#hosts/workflow/session/handoff-steps.js";
import { startSessionTimeoutStep } from "#hosts/workflow/session/timeout-steps.js";
import { resolveInitialTurnCallerStep } from "#hosts/workflow/subagents/parent-notification.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { settleContinuationConflictStep } from "#hosts/workflow/runtime/continuation-conflict-step.js";
import { createTurnControl } from "#execution/session/turn-control.js";

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
};

const mocks = vi.hoisted(() => ({
  failSession: vi.fn(async ({ error }: { error: unknown }) => {
    throw error;
  }),
  getWritable: vi.fn(() => new WritableStream<Uint8Array>()),
}));

vi.mock("@workflow/core", () => ({
  getWorkflowMetadata: () => ({
    workflowRunId: "session-1",
    workflowStartedAt: new Date("2026-02-01T00:00:00.000Z"),
  }),
  getWritable: mocks.getWritable,
}));

vi.mock("../../../execution/session/program.js", () => ({
  failSession: mocks.failSession,
  runPreparedSession: vi.fn(),
}));

vi.mock("../../../execution/session-inbox/inbox.js", () => ({ createSessionInbox: vi.fn() }));
vi.mock("./timeout-steps.js", () => ({
  cancelSessionTimeoutStep: vi.fn(),
  startSessionTimeoutStep: vi.fn(),
}));
vi.mock("../../../execution/session/turn-control.js", () => ({ createTurnControl: vi.fn() }));
vi.mock("#hosts/workflow/subagents/parent-notification.js", () => ({
  resolveInitialTurnCallerStep: vi.fn(),
}));
vi.mock("../../../execution/delegated-session-context.js", () => ({
  hasDelegatedSessionContext: vi.fn(),
}));
vi.mock("../runtime/continuation-conflict-step.js", () => ({
  settleContinuationConflictStep: vi.fn(),
}));
vi.mock("../runtime/hook-ownership.js", () => ({
  isHookConflictError: (error: unknown) =>
    typeof error === "object" && error !== null && "hookConflict" in error,
}));
vi.mock("../../../execution/eve-workflow-attributes.js", () => ({
  readChannelRequestId: vi.fn(),
  readRootSessionId: vi.fn(),
}));
vi.mock("./handoff-steps.js", () => ({
  endRetiredTaskRunsStep: vi.fn(),
  prepareSuccessorStep: vi.fn(async () => ({ kind: "source-gone" as const })),
  readSessionStreamTailStep: vi.fn(),
  signalSessionAnchorStep: vi.fn(),
  signalSessionOwnerActivationStep: vi.fn(),
}));
vi.mock("./handoff.js", () => ({
  claimHandoffHooks: vi.fn(async () => {}),
  claimHandoffLease: vi.fn(async () => {}),
  sendSessionHandover: vi.fn(async () => {}),
  sessionAnchorToken: (sessionId: string) => `${sessionId}:anchor`,
}));

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function initialInput(overrides: Record<string, unknown> = {}) {
  return {
    input: { message: "hello" },
    kind: "initial" as const,
    ownerDeploymentId: "deployment-1",
    serializedContext: {
      "eve.bundle": { source: { kind: "bundled" } },
      ...(overrides.serializedContext as Record<string, unknown> | undefined),
    },
    ...overrides,
  } as Parameters<typeof bootInitialOwner>[0];
}

function subagentInput(overrides: Record<string, unknown> = {}) {
  return initialInput({
    ...overrides,
    serializedContext: {
      "eve.bundle": { nodeId: "child", source: { kind: "bundled" } },
      ...(overrides.serializedContext as Record<string, unknown> | undefined),
    },
  });
}

function createInbox() {
  const claimed: string[] = [];
  return {
    addToken(token: string) {
      if (!claimed.includes(token)) claimed.push(token);
    },
    claimSessionHook: vi.fn(async (token: string) => {
      if (!claimed.includes(token)) claimed.push(token);
    }),
    get claimedTokens() {
      return [...claimed];
    },
    dispose: vi.fn(async () => {}),
    hasPending: vi.fn(() => false),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(startSessionTimeoutStep).mockResolvedValue({ runId: "timeout-run-1" });
  vi.mocked(createTurnControl).mockImplementation(() => ({
    cancellation: new AbortController(),
    steering: new AbortController(),
  }));
  vi.mocked(resolveInitialTurnCallerStep).mockResolvedValue(undefined);
  vi.mocked(hasDelegatedSessionContext).mockReturnValue(false);
  vi.mocked(settleContinuationConflictStep).mockResolvedValue(undefined);
});

describe("bootInitialOwner", () => {
  it("preserves the authenticated creator on the first delivery", async () => {
    vi.mocked(createSessionInbox).mockReturnValue(createInbox() as never);
    const auth = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    };
    const boot = await bootInitialOwner(
      initialInput({
        serializedContext: { "eve.auth": auth, "eve.bundle": { source: { kind: "bundled" } } },
      }),
      "session-1",
      workflowOwnerPorts("session-1"),
    );
    expect(boot?.session.start.kind).toBe("turn");
    expect(
      boot?.session.start.kind === "turn" ? boot.session.start.input?.auth : undefined,
    ).toEqual(auth);
  });

  it("creates a local subagent session and resolves its caller in the workflow body without boot steps", async () => {
    const inbox = createInbox();
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);
    vi.mocked(hasDelegatedSessionContext).mockReturnValue(true);

    const boot = await bootInitialOwner(
      subagentInput({
        serializedContext: {
          "eve.bundle": { nodeId: "subagents/researcher", source: { kind: "bundled" } },
          "eve.channel": {
            kind: "subagent",
            state: {
              callId: "call-1",
              parentContinuationToken: "parent-reply-hook",
              parentSessionId: "parent-1",
              subagentName: "researcher",
            },
          },
        },
      }),
      "session-1",
      workflowOwnerPorts("session-1"),
    );

    expect(resolveInitialTurnCallerStep).not.toHaveBeenCalled();
    expect(inbox.claimSessionHook).toHaveBeenCalledOnce();
    expect(createTurnControl).toHaveBeenCalledOnce();
    expect(boot?.session.initialTurnControl).toBeDefined();
    expect(boot?.session.caller).toEqual({
      callId: "call-1",
      replyTo: { kind: "hook", token: "parent-reply-hook" },
      subagentName: "researcher",
    });
    expect(startSessionTimeoutStep).not.toHaveBeenCalled();
    await boot!.session.sessionTimeoutControl!.start();
    expect(startSessionTimeoutStep).toHaveBeenCalledOnce();
  });

  it("creates a root session in the workflow body, without a step", async () => {
    const inbox = createInbox();
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);

    const boot = await bootInitialOwner(
      initialInput({ input: { message: "hello", outputSchema: { type: "object" } } }),
      "session-1",
      workflowOwnerPorts("session-1"),
    );

    expect(boot?.session.history).toEqual([]);
    expect(boot?.session.sessionState).toMatchObject({
      hasProxyInputRequests: false,
      sessionId: "session-1",
      snapshot: { session: { outputSchema: { type: "object" }, sessionId: "session-1" } },
    });
  });

  it("waits for stable and alias ownership before returning", async () => {
    const stableClaim = deferred<void>();
    const aliasClaim = deferred<void>();
    const inbox = createInbox();
    inbox.claimSessionHook
      .mockImplementationOnce(async (token: string) => {
        await stableClaim.promise;
        inbox.addToken(token);
      })
      .mockImplementationOnce(async (token: string) => {
        await aliasClaim.promise;
        inbox.addToken(token);
      });
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);
    let booted = false;

    const bootPromise = bootInitialOwner(
      initialInput({
        serializedContext: {
          "eve.bundle": { source: { kind: "bundled" } },
          "eve.continuationToken": "channel:conversation-1",
        },
      }),
      "session-1",
      workflowOwnerPorts("session-1"),
    ).then((boot) => {
      booted = true;
      return boot;
    });

    await vi.waitFor(() => expect(inbox.claimSessionHook).toHaveBeenCalledTimes(2));
    stableClaim.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(booted).toBe(false);
    aliasClaim.resolve();
    await expect(bootPromise).resolves.toBeDefined();
  });

  it("settles an alias conflict and releases the inbox", async () => {
    const inbox = createInbox();
    inbox.claimSessionHook
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ hookConflict: true });
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);
    const continuationConflictCommand = { kind: "reset", reason: "replaced" } as const;

    await expect(
      bootInitialOwner(
        initialInput({
          continuationConflictCommand,
          serializedContext: {
            "eve.bundle": { source: { kind: "bundled" } },
            "eve.continuationToken": "channel:conversation-1",
          },
        }),
        "session-1",
        workflowOwnerPorts("session-1"),
      ),
    ).resolves.toBeUndefined();

    expect(settleContinuationConflictStep).toHaveBeenCalledWith({
      command: continuationConflictCommand,
      continuationToken: "channel:conversation-1",
    });
    expect(inbox.dispose).toHaveBeenCalledOnce();
  });

  it.each([
    { buffered: false, settled: true },
    { buffered: true, settled: false },
  ])(
    "handles a start-claimed continuation alias taken over before boot completes (buffered: $buffered)",
    async ({ buffered, settled }) => {
      const { createSessionInbox: realCreateSessionInbox } = await vi.importActual<
        typeof import("#execution/session-inbox/inbox.js")
      >("#execution/session-inbox/inbox.js");
      vi.mocked(createSessionInbox).mockImplementationOnce((transport) =>
        realCreateSessionInbox(transport),
      );
      const stableConfirm = deferred<void>();
      const aliasTakenOver = deferred<void>();
      const disposed: string[] = [];
      const continuationConflictCommand = {
        kind: "send",
        payload: { message: "hello" },
      } as const;
      const takeoverError = Object.assign(new Error("Hook token was force-claimed."), {
        claimedByRunId: "wrun_successor",
        name: "HookForceClaimedError",
      });

      const bootPromise = bootInitialOwner(
        initialInput({
          continuationConflictCommand,
          startClaim: "continuation",
          serializedContext: {
            "eve.bundle": { source: { kind: "bundled" } },
            "eve.continuationToken": "channel:conversation-1",
          },
        }),
        "session-1",
        {
          ...workflowOwnerPorts("session-1"),
          inboxTransport: {
            confirm: async (hook) => {
              if (hook.token === "channel:conversation-1") return;
              await stableConfirm.promise;
            },
            dispose: async (hook) => {
              disposed.push(hook.token);
            },
            isTakenOver: (error) => error === takeoverError,
            open: (token) => ({
              async *[Symbol.asyncIterator]() {
                if (token === "channel:conversation-1") {
                  if (buffered) yield { kind: "send" as const, payload: { message: "buffered" } };
                  aliasTakenOver.resolve();
                  throw takeoverError;
                }
                await new Promise<never>(() => {});
              },
              token,
            }),
            ownerRunId: () => "session-1",
          },
        },
      );

      await aliasTakenOver.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      stableConfirm.resolve();
      const boot = await bootPromise;

      if (settled) {
        expect(boot).toBeUndefined();
        expect(settleContinuationConflictStep).toHaveBeenCalledWith({
          command: continuationConflictCommand,
          continuationToken: "channel:conversation-1",
        });
        expect(disposed).toEqual(["eve:session:session-1:inbox"]);
      } else {
        expect(boot).toBeDefined();
        expect(settleContinuationConflictStep).not.toHaveBeenCalled();
        expect(disposed).toEqual([]);
        await boot?.inbox.dispose();
      }
    },
  );

  it("fails the session and releases the inbox when remote callback caller resolution fails", async () => {
    const inbox = createInbox();
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);
    const failure = new Error("boot failed");
    vi.mocked(resolveInitialTurnCallerStep).mockRejectedValue(failure);

    await expect(
      bootInitialOwner(
        subagentInput({
          serializedContext: {
            "eve.bundle": { nodeId: "subagents/researcher", source: { kind: "bundled" } },
            "eve.sessionCallback": {
              callId: "call-1",
              subagentName: "researcher",
              token: "tok",
              url: "https://example.com/cb",
            },
          },
        }),
        "session-1",
        workflowOwnerPorts("session-1"),
      ),
    ).rejects.toBe(failure);
    expect(mocks.failSession).toHaveBeenCalledOnce();
    expect(inbox.dispose).toHaveBeenCalledOnce();
  });

  it("does not create a timeout when session timeouts are disabled", async () => {
    const inbox = createInbox();
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);

    const boot = await bootInitialOwner(
      initialInput({ sessionTimeoutMs: false }),
      "session-1",
      workflowOwnerPorts("session-1"),
    );

    expect(boot?.session.initialTurnControl).toBeDefined();
    expect(boot?.session.sessionTimeoutControl).toBeUndefined();
    expect(createTurnControl).toHaveBeenCalledOnce();
    expect(startSessionTimeoutStep).not.toHaveBeenCalled();
  });

  it("forwards session retention to the session timeout control", async () => {
    const inbox = createInbox();
    vi.mocked(createSessionInbox).mockReturnValue(inbox as never);

    const boot = await bootInitialOwner(
      initialInput({ retention: 0 }),
      "session-1",
      workflowOwnerPorts("session-1"),
    );

    await boot!.session.sessionTimeoutControl!.start();
    expect(startSessionTimeoutStep).toHaveBeenCalledWith(expect.objectContaining({ retention: 0 }));
  });

  it("omits history and forwards ownerAttributes when preparing a handoff successor", async () => {
    const sessionState = createTestSessionState({
      continuationToken: "channel:current",
      sessionId: "session-1",
    });

    await workflowEntry({
      activationToken: "source-1:handoff:0",
      attemptKey: "source-1:0",
      checkpoint: {
        admittedDeliveryKeys: ["delivery-1"],
        history: [{ content: "large prior conversation", kind: "user", role: "user" }],
        retention: 0,
        serializedContext: { "eve.bundle": { source: { kind: "bundled" } } },
        sessionState,
        sessionTimeoutMs: 60_000,
        version: SESSION_CHECKPOINT_VERSION,
      },
      delivery: { kind: "deliver", payloads: [{ message: "hello" }] },
      handoffVersion: 3,
      hookTokens: ["eve:session:session-1:inbox"],
      kind: "handoff",
      ownerAttributesStamped: true,
      ownerDeploymentId: "deployment-2",
      sessionId: "session-1",
      sessionWritable: new WritableStream<Uint8Array>(),
      sourceEveVersion: "1.2.3",
      sourceRunId: "source-1",
    });

    expect(prepareSuccessorStep).toHaveBeenCalledWith({
      migration: {
        checkpoint: {
          serializedContext: { "eve.bundle": { source: { kind: "bundled" } } },
          sessionState,
          sessionTimeoutMs: 60_000,
        },
        kind: "current",
      },
      ownerAttributes: {
        sourceEveVersion: "1.2.3",
        stamped: true,
      },
      sessionId: "session-1",
      source: {
        hookTokens: ["eve:session:session-1:inbox"],
        runId: "source-1",
      },
    });
  });
});
