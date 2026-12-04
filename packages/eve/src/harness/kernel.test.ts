import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { createKernel } from "#harness/kernel.js";
import {
  NOOP_ATTACHMENT_PORT,
  NOOP_COMPACTION_PORT,
  NOOP_MODEL_PORT,
  NOOP_POLICY_PORT,
  NOOP_TOOL_PORT,
} from "#harness/ports.js";
import { eventsOf } from "#harness/publication.js";
import { foldPublication, saveProjection } from "#harness/session-machine/current.js";
import { writeTurnState, type ProgramRun } from "#harness/session-machine/state.js";
import type { HarnessSession, KernelConfig, StepResult } from "#harness/types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";

function baseSession(overrides: Partial<HarnessSession> = {}): HarnessSession {
  return {
    compaction: {},
    continuationToken: "tok-1",
    history: [],
    sessionId: "sess-1",
    ...overrides,
  };
}

function baseConfig(overrides: Partial<KernelConfig> = {}): KernelConfig {
  return {
    attachments: NOOP_ATTACHMENT_PORT,
    compaction: NOOP_COMPACTION_PORT,
    modelPort: NOOP_MODEL_PORT,
    policy: NOOP_POLICY_PORT,
    resolveModel: async () => {
      throw new Error("resolveModel should not be called");
    },
    toolPort: NOOP_TOOL_PORT,
    tools: new Map(),
    ...overrides,
  };
}

async function runInContext(
  step: ReturnType<typeof createKernel>,
  session: HarnessSession,
  input?: Parameters<ReturnType<typeof createKernel>>[1],
): Promise<StepResult> {
  return contextStorage.run(new ContextContainer(), () => step(session, input));
}

describe("createKernel", () => {
  it("throws when invoked outside a session context without stepContext", async () => {
    const step = createKernel(baseConfig());
    await expect(step(baseSession())).rejects.toThrow(
      "A session step runs inside its session's context.",
    );
  });

  it("runs with zero AsyncLocalStorage when explicit stepContext is provided", async () => {
    const compactHistory = vi.fn(async (step) => ({ next: null, session: step.session }));
    const step = createKernel(
      baseConfig({
        compactOnly: true,
        compaction: { ...NOOP_COMPACTION_PORT, compactHistory },
        stepContext: { hasDelegatedCaller: false, isScheduled: false },
      }),
    );

    const result = await step(baseSession());

    expect(compactHistory).toHaveBeenCalledTimes(1);
    expect(result.next).toBeNull();
  });

  it("routes compactOnly exclusively to compaction.compactHistory without invoking modelPort", async () => {
    const runModelStep = vi.fn();
    const compactHistory = vi.fn(async (step) => ({ next: null, session: step.session }));
    const step = createKernel(
      baseConfig({
        compactOnly: true,
        compaction: { ...NOOP_COMPACTION_PORT, compactHistory },
        modelPort: { ...NOOP_MODEL_PORT, runModelStep },
      }),
    );

    const result = await runInContext(step, baseSession());

    expect(compactHistory).toHaveBeenCalledTimes(1);
    expect(runModelStep).not.toHaveBeenCalled();
    expect(result.next).toBeNull();
  });

  it("clears session history on clearOnly without invoking modelPort or compaction", async () => {
    const runModelStep = vi.fn();
    const compactHistory = vi.fn();
    const published: SessionEvent[] = [];
    const ctx = new ContextContainer();
    const step = createKernel(
      baseConfig({
        clearOnly: true,
        compaction: { ...NOOP_COMPACTION_PORT, compactHistory },
        handleEvent: async (publication) => {
          foldPublication(ctx, publication);
          published.push(...eventsOf(publication));
        },
        modelPort: { ...NOOP_MODEL_PORT, runModelStep },
      }),
    );

    const session = baseSession({
      history: [{ kind: "user", role: "user", content: "hello" }],
    });
    const result = await contextStorage.run(ctx, () => step(session));

    expect(result.next).toBeNull();
    expect(result.session.history).toEqual([]);
    expect(published.some((event) => event.type === "context.settled")).toBe(true);
    expect(runModelStep).not.toHaveBeenCalled();
    expect(compactHistory).not.toHaveBeenCalled();
  });

  it("fails the turn with HOOK_FAILED when policy.takeTurnFailure reports an effect failure", async () => {
    const runModelStep = vi.fn();
    const published: SessionEvent[] = [];
    const ctx = new ContextContainer();
    const step = createKernel(
      baseConfig({
        handleEvent: async (publication) => {
          foldPublication(ctx, publication);
          published.push(...eventsOf(publication));
        },
        modelPort: { ...NOOP_MODEL_PORT, runModelStep },
        policy: {
          ...NOOP_POLICY_PORT,
          takeTurnFailure: () => "guardrail tripped",
        },
      }),
    );

    const result = await contextStorage.run(ctx, () =>
      step(baseSession(), { message: "start turn" }),
    );

    expect(runModelStep).not.toHaveBeenCalled();
    expect(result.next).toBeNull();
    expect(result.settledTurn).toMatchObject({ isError: true, output: "guardrail tripped" });
    expect(
      published.some(
        (event) => event.type === "turn.settled" && event.data.error?.code === "HOOK_FAILED",
      ),
    ).toBe(true);
  });

  it("resumes a runnable program when not steered, and stops it before modelPort when steered", async () => {
    const program: ProgramRun = {
      agentCalls: 0,
      callId: "call-prog",
      code: "return 1;",
      counts: {},
      event: { sequence: 1, stepIndex: 0, turnId: "turn-1" },
      maxSubagents: 1,
      pending: [],
      resolutions: [],
      security: { signingKey: "k" },
      toolName: "run_code",
      unfinished: [],
    };
    const projection = {
      ...initialSessionProjection(),
      view: {
        ...emptySessionView(),
        session: {
          ...emptySessionView().session,
          activeTurnId: "turn-1",
          latestTurnId: "turn-1",
          status: "open" as const,
        },
        turns: {
          "turn-1": {
            cause: { deliveryId: "d_0" },
            follows: null,
            introducedAt: 0,
            startedAt: "1970-01-01T00:00:00.000Z",
            status: "running" as const,
            turnId: "turn-1",
          },
        },
      },
    };
    const sessionWithProgram = writeTurnState(saveProjection(baseSession(), projection), {
      programs: [program],
      remembered: {},
      suspended: [],
    });

    const runProgramStep = vi.fn(async (s) => ({ next: null, session: s.session }));
    const stopProgram = vi.fn(async (s) => {
      s.session = writeTurnState(s.session, { remembered: {}, suspended: [] });
    });
    const runModelStep = vi.fn(async (s) => ({ next: null, session: s.session }));

    const unsteered = createKernel(
      baseConfig({
        modelPort: { ...NOOP_MODEL_PORT, runModelStep },
        toolPort: { ...NOOP_TOOL_PORT, runProgramStep, stopProgram },
      }),
    );
    await contextStorage.run(new ContextContainer(), () => unsteered(sessionWithProgram));
    expect(runProgramStep).toHaveBeenCalledTimes(1);
    expect(stopProgram).not.toHaveBeenCalled();
    expect(runModelStep).not.toHaveBeenCalled();

    runProgramStep.mockClear();
    const steered = createKernel(
      baseConfig({
        modelPort: { ...NOOP_MODEL_PORT, runModelStep },
        toolPort: { ...NOOP_TOOL_PORT, runProgramStep, stopProgram },
      }),
    );
    await contextStorage.run(new ContextContainer(), () =>
      steered(sessionWithProgram, { message: "actually do something else" }),
    );
    expect(stopProgram).toHaveBeenCalledTimes(1);
    expect(runProgramStep).not.toHaveBeenCalled();
    expect(runModelStep).toHaveBeenCalledTimes(1);
  });
});
