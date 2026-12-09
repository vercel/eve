import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deriveOpenCodeResult } from "../harnesses/opencode/index.ts";
import { parseAgentTelemetry } from "./agent-result.ts";
import type { Environment, ExecOptions, ProcessResult } from "./docker.ts";
import type { Harness, HarnessRunContext } from "./harness.ts";
import { compareHarnesses, renderHarnessComparison } from "./harness-comparison.ts";
import { isEfficiencySample, isMeasured } from "./measurement.ts";
import { summarize, type JobResult, type StepResult, type TrialResult } from "./result.ts";
import { collectTrialMeasurement } from "./measurement.ts";
import { readReward, runHarnessSetup } from "./trial.ts";

const failed: StepResult = { status: "failed", exitCode: 1, durationMs: 100 };
const failure = { type: "runner.error", message: "Provider rejected the model" };
// Usage proving the harness completed at least one model call.
const ran = { inputTokens: 10, outputTokens: 2, cachedTokens: 0, costUsd: 0 };
const NOT_MEASURED = "; no model call completed, so the trial is not a measurement";

function collect(
  value: unknown,
  options: {
    agent?: StepResult;
    reward?: number | null;
    forwardEnv?: Readonly<Record<string, string>>;
    error?: string;
  } = {},
) {
  return collectTrialMeasurement({
    agent: failed,
    reward: 0,
    telemetry: parseAgentTelemetry(value),
    forwardEnv: {},
    ...options,
  });
}

test("failed agents before any model call are gaps with a structured diagnostic", () => {
  assert.deepEqual(collect({ failure, usage: {} }), {
    agent: failed,
    reward: null,
    error: `Agent failed (runner.error): Provider rejected the model${NOT_MEASURED}`,
  });
  assert.equal(collect({ failure }, { reward: 1 }).reward, null);
  assert.equal(collect({ failure, usage: { ...ran, inputTokens: 0 } }, { reward: 1 }).reward, null);
});

test("failed agents after a model call are scored by the verifier, as losses or wins", () => {
  for (const reward of [0, 1]) {
    const measurement = collect({ failure, usage: ran }, { reward });
    assert.deepEqual(measurement, {
      agent: failed,
      reward,
      usage: ran,
      error: "Agent failed (runner.error): Provider rejected the model",
    });
    assert.equal(isMeasured(measurement), true);
  }
  // A verifier that wrote no reward is still a gap, whatever the agent did.
  const gap = collect({ failure, usage: ran }, { reward: null });
  assert.equal(gap.reward, null);
  assert.equal(isMeasured(gap), false);
});

test("a harness-reported deadline stop is measured as a timeout, like any other harness", () => {
  const stopped = {
    type: "agent.timeout",
    message: "stream did not settle before the agent timeout",
  };
  for (const usage of [ran, undefined]) {
    const expected: { agent: StepResult; reward: number; usage?: typeof ran } = {
      agent: { ...failed, status: "timeout" },
      reward: 0,
    };
    if (usage) expected.usage = usage;
    assert.deepEqual(
      collect({ status: "failed", failure: stopped, usage }, { reward: 0 }),
      expected,
    );
  }
});

test("a reported deadline stop is a timeout whatever the exit, because a harness may stop itself and exit 0", () => {
  const stopped = {
    type: "agent.timeout",
    message: "stream did not settle before the agent timeout",
  };
  const completed: StepResult = { status: "completed", exitCode: 0, durationMs: 100 };
  const timedOut: StepResult = { status: "timeout", exitCode: null, durationMs: 100 };
  for (const agent of [completed, timedOut]) {
    assert.deepEqual(collect({ failure: stopped, usage: ran }, { agent }), {
      agent: { ...agent, status: "timeout" },
      reward: 0,
      usage: ran,
    });
  }
  // An agent that never started stays skipped.
  const skippedAgent: StepResult = { status: "skipped", exitCode: null, durationMs: 0 };
  assert.equal(
    collect({ failure: stopped }, { agent: skippedAgent, reward: null }).agent.status,
    "skipped",
  );
});

test("missing or malformed failure uses only the generic exit-code diagnostic", () => {
  for (const value of [
    {},
    { failure: "raw failure", transcript: "private transcript" },
    { failure: { type: "runner.error", message: { headers: "private headers" } } },
  ]) {
    assert.deepEqual(collect(value), {
      agent: failed,
      reward: null,
      error: `Agent failed (exit code 1)${NOT_MEASURED}`,
    });
    // The runner's own error is kept ahead of the agent's, so neither hides the other.
    assert.equal(
      collect(value, { error: "environment download failed" }).error,
      `environment download failed; Agent failed (exit code 1)${NOT_MEASURED}`,
    );
  }
  assert.equal(
    collect({}, { agent: { ...failed, exitCode: null } }).error,
    `Agent failed (exit code unknown)${NOT_MEASURED}`,
  );
  assert.equal(
    collect({ usage: ran }, { agent: { ...failed, exitCode: 137 } }).error,
    "Agent failed (exit code 137)",
  );
});

test("collector whitelists telemetry and never spreads structured failure or unknown fields", () => {
  const sessionMetrics = [{ toolCallsPerTurn: [0, 1] }];
  const telemetry = {
    failure: { ...failure, headers: "private headers" },
    usage: ran,
    sessionMetrics,
    transcript: "private transcript",
    request: "private request",
  };
  assert.deepEqual(
    collectTrialMeasurement({ agent: failed, reward: 0, telemetry, forwardEnv: {} }),
    {
      agent: failed,
      reward: 0,
      usage: ran,
      sessionMetrics,
      error: "Agent failed (runner.error): Provider rejected the model",
    },
  );
});

test("structured fatal failures before any model call void exit-zero runs and record the agent as failed", () => {
  const agent: StepResult = Object.freeze({ ...failed, status: "completed", exitCode: 0 });
  for (const reward of [0, 1, null]) {
    assert.deepEqual(
      collect(
        { failure: { type: "fatal", message: "Provider rejected secret-key" } },
        { agent, reward, forwardEnv: { API_KEY: "secret-key" } },
      ),
      {
        agent: { status: "failed", exitCode: 0, durationMs: 100 },
        reward: null,
        error: `Agent failed (fatal): Provider rejected [REDACTED]${NOT_MEASURED}`,
      },
    );
  }
});

test("fatal structured status after a model call keeps the verifier reward but is not an efficiency sample", () => {
  const agent: StepResult = Object.freeze({ ...failed, status: "completed", exitCode: 0 });
  const sessionMetrics = [{ toolCallsPerTurn: [0, 1] }];
  for (const failure of [
    undefined,
    null,
    {},
    { type: "fatal", message: " " },
    { type: "fatal", message: { private: "diagnostic" } },
    { type: "fatal", message: "x".repeat(8 * 1024 * 1024) },
  ]) {
    for (const reward of [0, 1, null]) {
      const measurement = collect(
        { status: "failed", failure, usage: ran, sessionMetrics },
        { agent, reward },
      );
      assert.deepEqual(measurement, {
        agent: { ...agent, status: "failed" },
        reward,
        usage: ran,
        sessionMetrics,
        error: "Agent failed (reported status: failed)",
      });
      assert.equal(
        isEfficiencySample(measurement),
        false,
        "an exit-0 crash is not a fast, cheap run",
      );
    }
  }
  // The caller's step is not mutated.
  assert.deepEqual(agent, { status: "completed", exitCode: 0, durationMs: 100 });
});

test("exit-zero OpenCode errors before any model call cannot become measured zeros in an offline comparison", () => {
  const agent: StepResult = { status: "completed", exitCode: 0, durationMs: 100 };
  function job(harness: string, result: unknown): JobResult {
    const trial: TrialResult = {
      task: "offline-task",
      attempt: 1,
      harness,
      model: "fixture/model",
      verifier: failed,
      ...collect(result, { agent }),
      startedAt: "2026-09-19T00:00:00.000Z",
      finishedAt: "2026-09-19T00:00:01.000Z",
    };
    return {
      job: `offline-${harness}`,
      harness,
      model: trial.model,
      dataset: { name: "offline", version: "1", commit: "fixture-commit" },
      trials: [trial],
      summary: summarize([trial]),
      provenance: {
        runner: { repository: "example/runner", revision: "fixture-revision" },
        source: { repository: "example/agent", revision: "fixture-revision", path: "." },
        run: {
          repository: "example/runner",
          id: "1",
          attempt: 1,
          url: "https://example.com/runs/1",
        },
        execution: {
          attempts: 1,
          concurrency: 1,
          nativeBuild: false,
          topology: "sandbox-per-trial",
          snapshot: false,
          vcpus: 1,
        },
        harness: { key: `offline-${harness}` },
        verifiers: { "offline-task": "fixture-verifier" },
      },
    };
  }

  const completed = deriveOpenCodeResult("", 0);
  const control = job("control", completed);
  const valid = job("opencode", completed);
  assert.deepEqual(compareHarnesses([control, valid]).issues, []);
  assert.equal(compareHarnesses([control, valid]).compatible, true);
  assert.equal(valid.trials[0]!.reward, 0);

  for (const error of [undefined, null, [], {}, { data: { message: {} } }, { message: " " }]) {
    const derived = deriveOpenCodeResult(JSON.stringify({ type: "error", error }), 0);
    assert.deepEqual(derived, { status: "failed", exitCode: 0 });
    const result = job("opencode", derived);
    const comparison = compareHarnesses([control, result]);
    assert.equal(comparison.complete, false);
    assert.deepEqual(comparison.issues, [
      "offline-opencode (opencode): offline-task attempt 1: incomplete or invalid reward.",
    ]);
    assert.deepEqual(result.trials[0]!.agent, { ...agent, status: "failed" });
    assert.equal(result.trials[0]!.reward, null);
    assert.equal(result.trials[0]!.error, `Agent failed (reported status: failed)${NOT_MEASURED}`);
    for (const format of ["console", "markdown"] as const) {
      const output = renderHarnessComparison(comparison, format);
      assert.match(
        output,
        /INCOMPLETE — controls match, but unmeasured trials leave gaps; comparative metrics withheld/u,
      );
      assert.doesNotMatch(output, /Score \(mean reward\)|Task:/u);
    }
  }
});

test("completed agents keep genuine zero grades with failed verifiers", () => {
  const agent: StepResult = { ...failed, status: "completed", exitCode: 0 };
  const trial: Pick<TrialResult, "agent" | "verifier" | "reward" | "error"> = {
    verifier: failed,
    ...collect({}, { agent }),
  };
  assert.equal(trial.reward, 0);
  assert.equal(trial.verifier.status, "failed");
  assert.equal(trial.error, undefined);
  assert.deepEqual(collect({}, { agent, reward: 1 }), { agent, reward: 1 });
});

test("timeout budget-zero survives partial failure telemetry after a killed run", () => {
  for (const exitCode of [null, 137]) {
    const agent: StepResult = { ...failed, status: "timeout", exitCode };
    for (const telemetry of [{ failure }, { status: "failed" }, { status: "failed", failure }]) {
      assert.deepEqual(collect(telemetry, { agent }), { agent, reward: 0 });
    }
  }
});

test("skipped measurements retain their existing behavior", () => {
  const agent: StepResult = { ...failed, status: "skipped", exitCode: null };
  assert.deepEqual(collect({}, { agent, reward: null }), { agent, reward: null });
});

function setupEnvironment(result: Partial<ProcessResult>) {
  const calls: { command: string; options: ExecOptions | undefined }[] = [];
  const environment: Environment = {
    async exec(command, options) {
      calls.push({ command, options });
      options?.log?.write("installing\n");
      return { exitCode: 0, timedOut: false, aborted: false, stdout: "", stderr: "", ...result };
    },
    upload: async () => undefined,
    download: async () => true,
    remove: async () => undefined,
  };
  return { environment, calls };
}

const setupContext: HarnessRunContext = {
  model: "openai/gpt-5.4",
  installDir: "/installed-agent",
  instructionPath: "/installed-agent/instruction.md",
  taskWorkdir: "/app",
  logsDir: "/logs/agent",
  mcpServers: [],
  agentTimeoutMs: 600_000,
};

function setupHarness(setupCommand?: Harness["setupCommand"]): Harness {
  const harness: { -readonly [K in keyof Harness]: Harness[K] } = {
    name: "fake",
    prepare: async () => ({ dir: "/bundle" }),
    command: () => "true",
    env: () => ({}),
  };
  if (setupCommand) harness.setupCommand = setupCommand;
  return harness;
}

test("harness setup runs once with the build timeout, no credentials, and its own log", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const options = { cwd: "/app", timeoutMs: 1_234, signal, logPath: join(dir, "setup.log") };

  const { environment, calls } = setupEnvironment({});
  const run = await runHarnessSetup(
    environment,
    setupHarness((ctx) => `sh ${ctx.installDir}/setup.sh`),
    setupContext,
    options,
  );
  assert.equal(run?.step.status, "completed");
  assert.equal(run?.step.exitCode, 0);
  assert.equal(run?.error, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.command, "sh /installed-agent/setup.sh");
  assert.equal(calls[0]!.options?.cwd, "/app");
  assert.equal(calls[0]!.options?.timeoutMs, 1_234);
  assert.equal(calls[0]!.options?.signal, signal);
  assert.equal(calls[0]!.options?.env, undefined);
  assert.equal(await readFile(join(dir, "setup.log"), "utf8"), "installing\n");

  // Harnesses without the hook run nothing and leave no setup log.
  const other = setupEnvironment({});
  assert.equal(
    await runHarnessSetup(other.environment, setupHarness(), setupContext, {
      ...options,
      logPath: join(dir, "other.log"),
    }),
    undefined,
  );
  assert.equal(other.calls.length, 0);
  await assert.rejects(readFile(join(dir, "other.log")), { code: "ENOENT" });
});

test("harness setup failures return their step and an error that makes the trial a gap", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = {
    cwd: "/app",
    timeoutMs: 1_234,
    signal: new AbortController().signal,
    logPath: join(dir, "setup.log"),
  };
  const harness = setupHarness(() => "sh /installed-agent/setup.sh");
  const cases: [Partial<ProcessResult>, StepResult["status"], RegExp][] = [
    [{ exitCode: 2 }, "failed", /^Harness setup failed \(exit code 2; see setup\.log\)$/u],
    [{ exitCode: null, timedOut: true }, "timeout", /^Harness setup timed out after 1234 ms/u],
    [{ exitCode: null, aborted: true }, "failed", /^Harness setup was cancelled$/u],
  ];
  for (const [result, status, message] of cases) {
    const { environment } = setupEnvironment(result);
    const run = await runHarnessSetup(environment, harness, setupContext, options);
    assert.equal(run?.step.status, status);
    assert.equal(run?.step.exitCode, result.exitCode);
    assert.match(run?.error ?? "", message);
    // runTrial records the error with the agent never started.
    const agent: StepResult = { status: "skipped", exitCode: null, durationMs: 0 };
    const trial = collect({}, { agent, reward: null, error: run!.error! });
    assert.deepEqual(trial, { agent, reward: null, error: run!.error! });
    assert.equal(isMeasured(trial), false);
  }
});

test("diagnostics redact all nonempty forwarded values literally in both failure fields", () => {
  const forwardEnv = {
    FIRST_KEY: "key.+[one]$",
    SECOND_KEY: "other-secret",
    SHORT_KEY: "shared",
    LONG_KEY: "shared-long-secret",
    MULTILINE_KEY: "line\nbreak",
    EMPTY: "",
  };
  const result = collect(
    {
      failure: {
        type: "runner.key.+[one]$",
        message: "key.+[one]$ other-secret shared-long-secret shared line\nbreak key.+[one]$",
      },
      usage: ran,
    },
    { forwardEnv },
  );
  assert.equal(
    result.error,
    "Agent failed (runner.[REDACTED]): [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]",
  );
  for (const value of Object.values(forwardEnv).filter(Boolean)) {
    assert.ok(!JSON.stringify(result).includes(value));
  }
});

test("redaction precedes the byte cap so secrets crossing the cap cannot leak a prefix", () => {
  const secret = `CREDENTIAL_START_${"s".repeat(4096)}_END`;
  const prefix = "x".repeat(1980);
  const result = collect(
    { failure: { type: "runner.error", message: `${prefix}${secret}${"y".repeat(4096)}` } },
    { forwardEnv: { KEY: secret } },
  );
  assert.ok(result.error!.includes("[REDACTED]"));
  assert.ok(!result.error!.includes("CREDENTIAL_START"));
  assert.equal(Buffer.byteLength(result.error!), 2048);
  assert.ok(result.error!.endsWith("..."));
});

test("diagnostics have a UTF-8-safe 2 KiB cap and normalize control characters", () => {
  const result = collect({ failure: { type: "runner.error", message: "😀".repeat(2048) } });
  assert.ok(Buffer.byteLength(result.error!) <= 2048);
  assert.ok(result.error!.endsWith("..."));
  assert.ok(!result.error!.includes("\ufffd"));
  assert.equal(
    collect({
      failure: { type: "runner.error", message: "first\n\tsecond\u0000\u007fthird" },
      usage: ran,
    }).error,
    "Agent failed (runner.error): first second third",
  );
});

test("existing collector errors are also redacted and bounded without changing timeout rewards", () => {
  const result = collect(
    {},
    {
      agent: { ...failed, status: "timeout" },
      forwardEnv: { KEY: "collector-secret" },
      error: `collector-secret ${"x".repeat(4096)}`,
    },
  );
  assert.equal(result.reward, 0);
  assert.ok(result.error!.startsWith("[REDACTED] "));
  assert.ok(!result.error!.includes("collector-secret"));
  assert.equal(Buffer.byteLength(result.error!), 2048);
});

test("readReward refuses symlinked files and symlinked verifier directories", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-reward-symlink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hostFile = join(dir, "host-secret.txt");
  await writeFile(hostFile, "1\n");
  const verifierDir = join(dir, "verifier");
  await mkdir(verifierDir);
  await symlink(hostFile, join(verifierDir, "reward.txt"));
  assert.equal(await readReward(verifierDir), null);

  const realDir = join(dir, "real-verifier");
  await mkdir(realDir);
  await writeFile(join(realDir, "reward.txt"), "1\n");
  const linkedDir = join(dir, "linked-verifier");
  await symlink(realDir, linkedDir);
  assert.equal(await readReward(linkedDir), null);
});
