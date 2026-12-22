import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import {
  createDurableSessionState,
  readDurableSession,
  replaceDurableSessionSnapshot,
} from "#execution/durable-session-store.js";
import { publishSessionEvents } from "#execution/publish-session-events.js";
import { applyValueDelta } from "#execution/session/value-delta.js";
import { SESSION_PROJECTION_STATE_KEY } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { stopIdleSessionSandboxStep } from "#hosts/workflow/session/idle-sandbox-step.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { foldLines } from "#protocol/session-projection/fold.js";

const mockState = vi.hoisted(() => ({
  stopIdle: vi.fn(),
}));

vi.mock("#runtime/sessions/serialize-context.js", () => ({
  deserializeContext: vi.fn(async () => {
    const ctx = new ContextContainer();
    ctx.setVirtualContext(SandboxKey, {
      stopIdle: mockState.stopIdle,
    } as never);
    return ctx;
  }),
}));

vi.mock("#execution/session/step-scope/run-step.js", () => ({
  withContextScope: vi.fn(
    async (
      _ctx: ContextContainer,
      session: HarnessSession,
      fn: (session: HarnessSession) => Promise<{ result: unknown; session: HarnessSession }>,
    ) => {
      await fn(session);
      return { result: undefined, session };
    },
  ),
}));

vi.mock("#execution/publish-session-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/publish-session-events.js")>()),
  enterSessionStep: vi.fn((input: unknown) => input),
  publishSessionEvents: vi.fn(),
}));

function openSessionState() {
  const projection = initialSessionProjection();
  foldLines(
    projection.view,
    [{ at: "2026-10-09T00:00:00.000Z", facts: [{ data: {}, type: "session.started" }] }],
    0,
  );
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "idle-step-test",
    history: [],
    sandboxState: {
      running: { idleTimeoutMs: 0 },
      session: { providerName: "vercel", state: { sandboxName: "sbx" }, stateProtocolVersion: 1 },
    },
    sessionId: "session-idle-step",
    state: { [SESSION_PROJECTION_STATE_KEY]: projection },
  };
  return createDurableSessionState({ session });
}

beforeEach(() => {
  mockState.stopIdle.mockReset();
  vi.mocked(publishSessionEvents).mockReset();
});

describe("stopIdleSessionSandboxStep", () => {
  it("persists lastReportedSessionId only when publishing sandbox.stopped succeeds", async () => {
    const sessionState = openSessionState();
    const stopped = {
      provider: "vercel",
      reason: "idle" as const,
      usage: {
        activeCpuMs: 120,
        durationMs: 4_000,
        providerSessionId: "sbx_idle_ok",
      },
    };
    mockState.stopIdle.mockResolvedValueOnce(stopped);
    vi.mocked(publishSessionEvents).mockImplementationOnce(async (step) => {
      expect(readDurableSession(step.sessionState).sandboxState).toEqual({
        lastReportedSessionId: "sbx_idle_ok",
        session: { providerName: "vercel", state: { sandboxName: "sbx" }, stateProtocolVersion: 1 },
      });
      return {
        cancelled: false,
        serializedContext: { published: true },
        sessionState: step.sessionState,
      };
    });

    const { stateDelta } = await stopIdleSessionSandboxStep({
      serializedContext: {},
      sessionState,
      sessionWritable: new WritableStream(),
    });
    const next = readDurableSession(applyValueDelta(sessionState, stateDelta.sessionState));

    expect(next.sandboxState).toEqual({
      lastReportedSessionId: "sbx_idle_ok",
      session: { providerName: "vercel", state: { sandboxName: "sbx" }, stateProtocolVersion: 1 },
    });
  });

  it("preserves a running marker created when a sandbox.stopped hook reopens the sandbox", async () => {
    const sessionState = openSessionState();
    const stopped = {
      provider: "vercel",
      reason: "idle" as const,
      usage: {
        activeCpuMs: 120,
        durationMs: 4_000,
        providerSessionId: "sbx_idle_reopened",
      },
    };
    mockState.stopIdle.mockResolvedValueOnce(stopped);
    vi.mocked(publishSessionEvents).mockImplementationOnce(async (step) => {
      const hydrated = readDurableSession(step.sessionState);
      return {
        cancelled: false,
        serializedContext: { reopened: true },
        sessionState: replaceDurableSessionSnapshot({
          session: {
            ...hydrated,
            sandboxState: {
              ...hydrated.sandboxState!,
              running: { idleTimeoutMs: 60_000 },
            },
          },
          state: step.sessionState,
        }),
      };
    });

    const { stateDelta } = await stopIdleSessionSandboxStep({
      serializedContext: {},
      sessionState,
      sessionWritable: new WritableStream(),
    });
    const next = readDurableSession(applyValueDelta(sessionState, stateDelta.sessionState));

    expect(next.sandboxState).toEqual({
      lastReportedSessionId: "sbx_idle_reopened",
      running: { idleTimeoutMs: 60_000 },
      session: { providerName: "vercel", state: { sandboxName: "sbx" }, stateProtocolVersion: 1 },
    });
  });

  it("does not persist lastReportedSessionId and retains pendingStopReason when publishing sandbox.stopped throws", async () => {
    const sessionState = openSessionState();
    const stopped = {
      provider: "vercel",
      reason: "idle" as const,
      usage: {
        activeCpuMs: 120,
        durationMs: 4_000,
        providerSessionId: "sbx_idle_failed_publish",
      },
    };
    mockState.stopIdle.mockResolvedValueOnce(stopped);
    vi.mocked(publishSessionEvents).mockRejectedValueOnce(new Error("stream write failed"));

    const { stateDelta } = await stopIdleSessionSandboxStep({
      serializedContext: {},
      sessionState,
      sessionWritable: new WritableStream(),
    });
    const next = readDurableSession(applyValueDelta(sessionState, stateDelta.sessionState));

    expect(next.sandboxState).toEqual({
      pendingStopReason: "idle",
      session: { providerName: "vercel", state: { sandboxName: "sbx" }, stateProtocolVersion: 1 },
    });
    expect(next.sandboxState?.lastReportedSessionId).toBeUndefined();
  });
});
