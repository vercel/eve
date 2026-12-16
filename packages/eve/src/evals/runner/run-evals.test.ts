import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "#client/client.js";
import { createEmptyDerivedFacts } from "#evals/runner/derive-run-facts.js";
import { createEvalTargetHandle } from "#evals/target.js";
import type {
  AssertionResult,
  EveEval,
  EveEvalConfig,
  EveEvalResult,
  EveEvalTaskResult,
} from "#evals/types.js";
import type { EvalReporter } from "#evals/runner/reporters/types.js";
import type { RunEvalsOptions } from "#evals/runner/run-evals.js";
import { captureConsoleOutput, captureLogRecords } from "#testing/log-records.js";

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
};

const mockedRunnerDependencies = vi.hoisted(() => ({
  executeTask: vi.fn(),
  resolveArtifactDirectory: vi.fn(),
  writeArtifacts: vi.fn(),
}));

vi.mock("./execute-task.js", () => ({
  executeTask: mockedRunnerDependencies.executeTask,
}));

vi.mock("./artifacts.js", () => ({
  resolveArtifactDirectory: mockedRunnerDependencies.resolveArtifactDirectory,
  writeArtifacts: mockedRunnerDependencies.writeArtifacts,
}));

import { runEvals } from "#evals/runner/run-evals.js";

const TEST_CONFIG: EveEvalConfig = {
  _tag: "EveEvalConfig",
  judge: { model: "openai/gpt-5.4-mini" },
};

type TaskOutcome = { result: EveEvalTaskResult; assertions: readonly AssertionResult[] };

function run(options: Omit<RunEvalsOptions, "config"> & { config?: EveEvalConfig }) {
  return runEvals({ config: TEST_CONFIG, ...options });
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function createTaskResult(label: string): TaskOutcome {
  return {
    result: {
      sessionEnded: false,
      data: label,
      reply: label,
      status: "completed",
      events: [],
      derived: createEmptyDerivedFacts(),
      traceContexts: [],
    },
    assertions: [],
  };
}

function createEval(id: string, overrides: Partial<EveEval> = {}): EveEval {
  return {
    _tag: "EveEval",
    id,
    test: async () => {},
    ...overrides,
  } as EveEval;
}

function mockArtifacts(): void {
  mockedRunnerDependencies.resolveArtifactDirectory.mockReturnValue("/tmp/eve-evals");
  mockedRunnerDependencies.writeArtifacts.mockResolvedValue(undefined);
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const unusedClient = new Client({ baseUrl: "http://localhost" });

const localTarget = createEvalTargetHandle({
  capabilities: { devRoutes: true },
  client: unusedClient,
  kind: "local",
  url: "http://localhost",
});

afterEach(() => {
  vi.resetAllMocks();
});

describe("runEvals", () => {
  it("runs up to eight evals in parallel when maxConcurrency is omitted", async () => {
    const deferreds = new Map<string, Deferred<TaskOutcome>>();
    const started: string[] = [];
    let active = 0;
    let peak = 0;

    const evaluations = Array.from({ length: 9 }, (_, index) => {
      const id = `eval-${index + 1}`;
      deferreds.set(id, createDeferred<TaskOutcome>());
      return createEval(id);
    });

    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(
      async ({ evaluation }: { evaluation: EveEval }) => {
        started.push(evaluation.id);
        active += 1;
        peak = Math.max(peak, active);

        const deferred = deferreds.get(evaluation.id);
        if (deferred === undefined) {
          throw new Error(`Missing deferred result for ${evaluation.id}`);
        }

        return deferred.promise.finally(() => {
          active -= 1;
        });
      },
    );

    const runPromise = run({
      evaluations,
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
    });

    await flushMicrotasks();

    expect(started).toHaveLength(8);
    expect(peak).toBe(8);

    deferreds.get("eval-1")?.resolve(createTaskResult("eval-1"));

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(started).toHaveLength(9);
    expect(peak).toBe(8);

    for (const evaluation of evaluations.slice(1)) {
      const deferred = deferreds.get(evaluation.id);
      if (deferred === undefined) {
        throw new Error(`Missing deferred result for ${evaluation.id}`);
      }

      deferred.resolve(createTaskResult(evaluation.id));
    }

    const summary = await runPromise;

    expect(summary.results).toHaveLength(9);
    expect(summary.passed).toBe(9);
    expect(summary.failed).toBe(0);
    expect(summary.scored).toBe(0);
    expect(summary.errored).toBe(0);
  });

  it("rejects a non-positive or non-integer maxConcurrency instead of spinning", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    for (const maxConcurrency of [0, -1, Number.NaN, 1.5]) {
      await expect(
        run({
          evaluations: [createEval("one")],
          target: localTarget,
          client: unusedClient,
          appRoot: "/tmp/app",
          reporters: [],
          maxConcurrency,
        }),
      ).rejects.toThrow(/maxConcurrency must be a positive integer/);
    }

    expect(mockedRunnerDependencies.executeTask).not.toHaveBeenCalled();
  });

  it("respects an explicit maxConcurrency", async () => {
    let active = 0;
    let peak = 0;

    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return createTaskResult("done");
    });

    const evaluations = Array.from({ length: 5 }, (_, index) => createEval(`eval-${index + 1}`));

    await run({
      evaluations,
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      maxConcurrency: 1,
    });

    expect(peak).toBe(1);
  });

  it("reports results in discovery order regardless of completion order", async () => {
    const first = createDeferred<TaskOutcome>();
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(
      async ({ evaluation }: { evaluation: EveEval }) => {
        if (evaluation.id === "a-first") return first.promise;
        return createTaskResult(evaluation.id);
      },
    );

    const runPromise = run({
      evaluations: [createEval("a-first"), createEval("b-second")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    first.resolve(createTaskResult("a-first"));

    const summary = await runPromise;
    expect(summary.results.map((result) => result.id)).toEqual(["a-first", "b-second"]);
  });

  it("drives run-level reporters across every eval", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const seen: string[] = [];
    const reporter: EvalReporter = {
      onRunStart: (evaluations) => {
        seen.push(`start:${evaluations.map((e) => e.id).join(",")}`);
      },
      onEvalComplete: (result: EveEvalResult) => {
        seen.push(`eval:${result.id}`);
      },
      onRunComplete: (summary) => {
        seen.push(`complete:${summary.results.length}`);
      },
    };

    await run({
      evaluations: [createEval("one"), createEval("two")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [reporter],
      maxConcurrency: 1,
    });

    expect(seen).toEqual(["start:one,two", "eval:one", "eval:two", "complete:2"]);
  });

  it("reports eval and traced-session starts before completion", async () => {
    const traceContext = {
      spanId: "0123456789abcdef",
      traceFlags: 1,
      traceId: "0123456789abcdef0123456789abcdef",
    };
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(
      async ({ onSessionStart }: { onSessionStart?: (event: unknown) => void }) => {
        onSessionStart?.({
          primary: true,
          sessionId: "session-1",
          startedAt: "2026-01-01T00:00:00.100Z",
          traceContext,
        });
        const outcome = createTaskResult("done");
        return {
          ...outcome,
          result: {
            ...outcome.result,
            traceContexts: [{ ...traceContext, primary: true, sessionId: "session-1" }],
          },
        };
      },
    );

    const seen: string[] = [];
    const reporter: EvalReporter = {
      onRunStart: () => {
        seen.push("run:start");
      },
      onEvalStart: (event) => {
        seen.push(`eval:start:${event.evaluation.id}`);
      },
      onSessionStart: (event) => {
        seen.push(`session:start:${event.sessionId}:${event.traceContext.traceId}`);
      },
      onEvalComplete: (result, context) => {
        seen.push(`eval:complete:${result.id}:${context?.traceContexts.length}`);
      },
      onRunComplete: () => {
        seen.push("run:complete");
      },
    };

    await run({
      evaluations: [createEval("traced")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [reporter],
      maxConcurrency: 1,
    });

    expect(seen).toEqual([
      "run:start",
      "eval:start:traced",
      `session:start:session-1:${traceContext.traceId}`,
      "eval:complete:traced:1",
      "run:complete",
    ]);
  });

  it("streams every captured workflow run id through verbose output", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue({
      ...createTaskResult("done"),
      result: {
        ...createTaskResult("done").result,
        sessions: [
          {
            derived: createEmptyDerivedFacts(),
            events: [],
            primary: true,
            sessionId: "wrun_primary",
            state: undefined,
            traceContexts: [],
          },
          {
            derived: createEmptyDerivedFacts(),
            events: [],
            primary: false,
            sessionId: "wrun_secondary",
            state: undefined,
            traceContexts: [],
          },
        ],
      },
    });
    const onEvalLog = vi.fn();

    await run({
      evaluations: [createEval("delegation")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      onEvalLog,
    });

    expect(onEvalLog.mock.calls).toEqual([
      ["delegation", "workflow run id (primary session): wrun_primary"],
      ["delegation", "workflow run id (secondary session): wrun_secondary"],
    ]);
  });

  it("scopes eval-defined reporters to the evals referencing them", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const seen: string[] = [];
    const scopedReporter: EvalReporter = {
      onRunStart: (evaluations) => {
        seen.push(`start:${evaluations.map((e) => e.id).join(",")}`);
      },
      onEvalComplete: (result) => {
        seen.push(`eval:${result.id}`);
      },
      onRunComplete: (summary) => {
        seen.push(`complete:${summary.results.map((r) => r.id).join(",")}`);
      },
    };

    await run({
      evaluations: [
        createEval("one", { reporters: [scopedReporter] }),
        createEval("two", { reporters: [scopedReporter] }),
        createEval("three"),
      ],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      maxConcurrency: 1,
    });

    expect(seen).toEqual(["start:one,two", "eval:one", "eval:two", "complete:one,two"]);
  });

  it("ignores eval-defined reporters when includeEvalReporters is false", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const onRunStart = vi.fn();
    const scopedReporter: EvalReporter = {
      onRunStart,
      onEvalComplete: () => undefined,
      onRunComplete: () => undefined,
    };

    await run({
      evaluations: [createEval("one", { reporters: [scopedReporter] })],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      includeEvalReporters: false,
    });

    expect(onRunStart).not.toHaveBeenCalled();
  });

  it("falls back to the config judge model for evals without their own", async () => {
    mockArtifacts();
    const seen: Array<string | undefined> = [];
    mockedRunnerDependencies.executeTask.mockImplementation(
      async ({ evaluation }: { evaluation: EveEval }) => {
        seen.push(evaluation.judge === undefined ? undefined : String(evaluation.judge.model));
        return createTaskResult(evaluation.id);
      },
    );

    await run({
      evaluations: [
        createEval("uses-config"),
        createEval("overrides", { judge: { model: "openai/gpt-5.4-override" } }),
      ],
      config: { _tag: "EveEvalConfig", judge: { model: "openai/gpt-5.4-mini" } },
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      maxConcurrency: 1,
    });

    expect(seen).toEqual(["openai/gpt-5.4-mini", "openai/gpt-5.4-override"]);
  });

  it("uses config maxConcurrency when no CLI override is set", async () => {
    let active = 0;
    let peak = 0;
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return createTaskResult("done");
    });

    await run({
      evaluations: Array.from({ length: 5 }, (_, index) => createEval(`eval-${index + 1}`)),
      config: { _tag: "EveEvalConfig", judge: { model: "openai/gpt-5.4-mini" }, maxConcurrency: 2 },
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
    });

    expect(peak).toBe(2);
  });

  it("repeats every eval, reporting each numbered attempt in discovery order", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));
    const config: EveEvalConfig = { ...TEST_CONFIG, repeat: 2 };
    const started: string[] = [];
    const reported: string[] = [];
    const reporter: EvalReporter = {
      onRunStart: () => {},
      onEvalStart: (event) => {
        started.push(`${event.evaluation.id}#${event.attempt}`);
      },
      onEvalComplete: (result) => {
        reported.push(`${result.id}#${result.attempt}`);
      },
      onRunComplete: () => {},
    };

    const fromConfig = await run({
      evaluations: [createEval("a"), createEval("b")],
      config,
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [reporter],
      maxConcurrency: 1,
    });

    expect(started).toEqual(["a#1", "a#2", "b#1", "b#2"]);
    expect(reported).toEqual(["a#1", "a#2", "b#1", "b#2"]);
    expect(fromConfig.passed).toBe(4);

    const fromCli = await run({
      evaluations: [createEval("a")],
      config,
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      repeat: 3,
    });

    expect(fromCli.results.map((result) => result.attempt)).toEqual([1, 2, 3]);

    await expect(
      run({
        evaluations: [createEval("a")],
        target: localTarget,
        client: unusedClient,
        appRoot: "/tmp/app",
        reporters: [],
        repeat: 0,
      }),
    ).rejects.toThrow(/repeat must be a positive integer/);
  });

  it("applies config timeouts while preserving eval and CLI overrides", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    await run({
      evaluations: [createEval("uses-config"), createEval("uses-eval", { timeoutMs: 2_000 })],
      config: {
        _tag: "EveEvalConfig",
        timeoutMs: 1_000,
      },
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      maxConcurrency: 1,
    });

    expect(mockedRunnerDependencies.executeTask.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        evaluation: expect.objectContaining({ id: "uses-config", timeoutMs: 1_000 }),
        timeoutMs: 1_000,
      }),
    );
    expect(mockedRunnerDependencies.executeTask.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        evaluation: expect.objectContaining({ id: "uses-eval", timeoutMs: 2_000 }),
        timeoutMs: 2_000,
      }),
    );

    mockedRunnerDependencies.executeTask.mockClear();

    await run({
      evaluations: [createEval("uses-cli", { timeoutMs: 2_000 })],
      config: {
        _tag: "EveEvalConfig",
        timeoutMs: 1_000,
      },
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      timeoutMs: 500,
    });

    expect(mockedRunnerDependencies.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 500 }),
    );
  });

  it("drives config reporters across every eval and dedupes eval references", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const seen: string[] = [];
    const configReporter: EvalReporter = {
      onRunStart: (evaluations) => {
        seen.push(`start:${evaluations.map((e) => e.id).join(",")}`);
      },
      onEvalComplete: (result) => {
        seen.push(`eval:${result.id}`);
      },
      onRunComplete: (summary) => {
        seen.push(`complete:${summary.results.length}`);
      },
    };

    await run({
      evaluations: [createEval("one", { reporters: [configReporter] }), createEval("two")],
      config: {
        _tag: "EveEvalConfig",
        judge: { model: "openai/gpt-5.4-mini" },
        reporters: [configReporter],
      },
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
      maxConcurrency: 1,
    });

    expect(seen).toEqual(["start:one,two", "eval:one", "eval:two", "complete:2"]);
  });

  it("writes run artifacts once with the aggregated summary", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const summary = await run({
      evaluations: [createEval("one")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [],
    });

    expect(mockedRunnerDependencies.resolveArtifactDirectory).toHaveBeenCalledWith("/tmp/app");
    expect(mockedRunnerDependencies.writeArtifacts).toHaveBeenCalledWith("/tmp/eve-evals", summary);
  });

  it("keeps onRunStart fail-fast before executing evals", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const failingReporter: EvalReporter = {
      onRunStart: async () => {
        throw new Error("missing reporter credentials");
      },
      onEvalComplete: () => undefined,
      onRunComplete: () => undefined,
    };

    await expect(
      run({
        evaluations: [createEval("one")],
        target: localTarget,
        client: unusedClient,
        appRoot: "/tmp/app",
        reporters: [failingReporter],
      }),
    ).rejects.toThrow(/missing reporter credentials/);

    expect(mockedRunnerDependencies.executeTask).not.toHaveBeenCalled();
    expect(mockedRunnerDependencies.writeArtifacts).not.toHaveBeenCalled();
  });

  it("writes artifacts before awaiting reporter queue completion", async () => {
    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockResolvedValue(createTaskResult("done"));

    const order: string[] = [];
    const artifactsWritten = createDeferred<void>();
    const evalCompleteGate = createDeferred<void>();
    mockedRunnerDependencies.writeArtifacts.mockImplementation(async () => {
      order.push("writeArtifacts");
      artifactsWritten.resolve();
    });

    const slowReporter: EvalReporter = {
      onRunStart: () => undefined,
      onEvalComplete: async () => {
        await evalCompleteGate.promise;
        order.push("onEvalComplete");
      },
      onRunComplete: () => {
        order.push("onRunComplete");
      },
    };

    const runPromise = run({
      evaluations: [createEval("one")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [slowReporter],
    });

    await artifactsWritten.promise;
    expect(order).toEqual(["writeArtifacts"]);

    evalCompleteGate.resolve();
    await runPromise;

    expect(order).toEqual(["writeArtifacts", "onEvalComplete", "onRunComplete"]);
  });

  it("contains reporter queue and onRunComplete rejections without poisoning later callbacks or losing artifacts", async () => {
    captureConsoleOutput();
    const { records } = captureLogRecords();
    const traceContext = {
      spanId: "0123456789abcdef",
      traceFlags: 1,
      traceId: "0123456789abcdef0123456789abcdef",
    };

    mockArtifacts();
    mockedRunnerDependencies.executeTask.mockImplementation(
      async ({
        evaluation,
        onSessionStart,
      }: {
        evaluation: EveEval;
        onSessionStart?: (event: unknown) => void;
      }) => {
        onSessionStart?.({
          primary: true,
          sessionId: `session-${evaluation.id}`,
          startedAt: "2026-01-01T00:00:00.100Z",
          traceContext,
        });
        return createTaskResult(evaluation.id);
      },
    );

    const healthySeen: string[] = [];
    const failingReporter: EvalReporter = {
      onRunStart: () => undefined,
      onEvalStart: async () => {
        throw new Error("eval start boom");
      },
      onSessionStart: async () => {
        throw new Error("session start boom");
      },
      onEvalComplete: async () => {
        throw new Error("eval complete boom");
      },
      onRunComplete: async () => {
        throw new Error("run complete boom");
      },
    };
    const healthyReporter: EvalReporter = {
      onRunStart: () => {
        healthySeen.push("run:start");
      },
      onEvalStart: (event) => {
        healthySeen.push(`eval:start:${event.evaluation.id}`);
      },
      onSessionStart: (event) => {
        healthySeen.push(`session:start:${event.sessionId}`);
      },
      onEvalComplete: (result) => {
        healthySeen.push(`eval:complete:${result.id}`);
      },
      onRunComplete: (summary) => {
        healthySeen.push(`run:complete:${summary.results.length}`);
      },
    };

    const summary = await run({
      evaluations: [createEval("one"), createEval("two")],
      target: localTarget,
      client: unusedClient,
      appRoot: "/tmp/app",
      reporters: [failingReporter, healthyReporter],
      maxConcurrency: 1,
    });

    expect(summary.passed).toBe(2);
    expect(mockedRunnerDependencies.writeArtifacts).toHaveBeenCalledWith("/tmp/eve-evals", summary);
    expect(healthySeen).toEqual([
      "run:start",
      "eval:start:one",
      "session:start:session-one",
      "eval:complete:one",
      "eval:start:two",
      "session:start:session-two",
      "eval:complete:two",
      "run:complete:2",
    ]);
    expect(records.filter((record) => record.level === "error").map((r) => r.message)).toEqual([
      "Eval reporter onEvalStart failed",
      "Eval reporter onSessionStart failed",
      "Eval reporter onEvalComplete failed",
      "Eval reporter onEvalStart failed",
      "Eval reporter onSessionStart failed",
      "Eval reporter onEvalComplete failed",
      "Eval reporter onRunComplete failed",
    ]);
  });
});
