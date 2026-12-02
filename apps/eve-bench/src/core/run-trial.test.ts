import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Environment, ExecOptions, ProcessResult } from "./docker.ts";
import type { Harness } from "./harness.ts";
import { isMeasured } from "./measurement.ts";
import type { McpServer, Task } from "./task.ts";
import { readReward, runTrial, type TrialInput } from "./trial.ts";

const mcpServer: McpServer = {
  name: "d0-fixture",
  transport: "streamable-http",
  url: "http://d0-fixture:8000/mcp",
  args: [],
};

function fakeTask(dir: string, mcpServers: readonly McpServer[] = []): Task {
  return {
    name: "fake-task",
    dir,
    instruction: "Do the thing.",
    mcpServers,
    artifacts: [],
    agentTimeoutMs: 60_000,
    buildTimeoutMs: 30_000,
    verifierTimeoutMs: 45_000,
    environment: { dockerfileDir: join(dir, "environment"), allowInternet: false, env: {} },
    verifierEnv: {},
    verifier: { mode: "shared", collect: [] },
  };
}

function fakeHarness(overrides: Partial<Harness> = {}): Harness {
  return {
    name: "fake",
    prepare: async () => ({ dir: "/bundle" }),
    setupCommand: (ctx) => `setup ${ctx.installDir}`,
    command: (ctx) => `agent ${ctx.instructionPath}`,
    env: (ctx) => ({ HARNESS_MODEL: ctx.model }),
    ...overrides,
  };
}

/** An in-memory task container: records every exec in order and serves the agent's and verifier's logs. */
function fakeEnvironment(
  exitCodes: { readonly setup?: number } = {},
  agentResult: object = {
    status: "completed",
    usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0 },
  },
) {
  const execs: { command: string; options: ExecOptions | undefined }[] = [];
  let removed = false;
  const environment: Environment = {
    async exec(command, options) {
      execs.push({ command, options });
      const result: ProcessResult = {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: "",
        stderr: "",
      };
      if (command === "pwd") return { ...result, stdout: "/app\n" };
      if (command.startsWith("setup ")) return { ...result, exitCode: exitCodes.setup ?? 0 };
      return result;
    },
    upload: async () => undefined,
    async download(containerPath, hostPath) {
      if (containerPath === "/logs/agent") {
        await mkdir(join(hostPath, "agent"), { recursive: true });
        await writeFile(join(hostPath, "agent", "result.json"), JSON.stringify(agentResult));
      }
      if (containerPath === "/logs/verifier") {
        await mkdir(join(hostPath, "verifier"), { recursive: true });
        await writeFile(join(hostPath, "verifier", "reward.txt"), "1\n");
      }
      return true;
    },
    async remove() {
      removed = true;
    },
  };
  return { environment, execs, removed: () => removed };
}

async function trialInput(
  t: TestContext,
  harness: Harness,
  task: (dir: string) => Task,
  environment?: Environment,
) {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-run-trial-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let started = 0;
  const input: TrialInput = {
    task: task(join(dir, "task")),
    attempt: 1,
    harness,
    bundle: { dir: join(dir, "bundle") },
    model: "openai/gpt-5.4",
    forwardEnv: { AI_GATEWAY_API_KEY: "fake-gateway-key" },
    job: "fake-job",
    dir: join(dir, "trial"),
    signal: new AbortController().signal,
    startEnvironment: async () => {
      started += 1;
      if (!environment) throw new Error("no environment expected");
      return environment;
    },
  };
  return { input, started: () => started };
}

const commands = (execs: readonly { command: string }[]) =>
  execs.map((exec) => exec.command.split(" ")[0]);

test("runTrial runs setup before the agent, gives only the agent the credentials, and records both steps", async (t) => {
  const fake = fakeEnvironment();
  const { input } = await trialInput(t, fakeHarness(), fakeTask, fake.environment);
  const result = await runTrial(input);

  const order = commands(fake.execs);
  assert.ok(order.indexOf("setup") > order.indexOf("mkdir"), order.join(","));
  assert.ok(order.indexOf("setup") < order.indexOf("agent"), order.join(","));
  assert.ok(order.indexOf("agent") < order.indexOf("bash"), order.join(","));

  const setup = fake.execs.find((exec) => exec.command.startsWith("setup "))!;
  assert.equal(setup.command, "setup /installed-agent");
  assert.deepEqual(
    { cwd: setup.options?.cwd, timeoutMs: setup.options?.timeoutMs, env: setup.options?.env },
    { cwd: "/app", timeoutMs: 30_000, env: undefined },
  );
  const agent = fake.execs.find((exec) => exec.command.startsWith("agent "))!;
  assert.equal(agent.command, "agent /installed-agent/instruction.md");
  assert.equal(agent.options?.cwd, "/app");
  assert.equal(agent.options?.timeoutMs, 60_000);
  assert.deepEqual(agent.options?.env, {
    AI_GATEWAY_API_KEY: "fake-gateway-key",
    HARNESS_MODEL: "openai/gpt-5.4",
  });

  assert.equal(result.setup?.status, "completed");
  assert.equal(result.setup?.exitCode, 0);
  assert.equal(result.agent.status, "completed");
  assert.equal(result.verifier.status, "completed");
  assert.equal(result.reward, 1);
  assert.equal(result.error, undefined);
  assert.equal(isMeasured(result), true);
  assert.equal(fake.removed(), true);
  assert.deepEqual(JSON.parse(await readFile(join(input.dir, "trial.json"), "utf8")), result);
});

test("runTrial records a harness without setupCommand without a setup step", async (t) => {
  const fake = fakeEnvironment();
  const { input } = await trialInput(
    t,
    fakeHarness({ setupCommand: undefined }),
    fakeTask,
    fake.environment,
  );
  const result = await runTrial(input);
  assert.equal(result.setup, undefined);
  assert.equal("setup" in result, false);
  assert.equal(result.agent.status, "completed");
});

test("a failed harness setup never starts the agent and leaves an unmeasured trial", async (t) => {
  const fake = fakeEnvironment({ setup: 3 });
  const { input } = await trialInput(t, fakeHarness(), fakeTask, fake.environment);
  const result = await runTrial(input);

  assert.deepEqual(
    commands(fake.execs).filter((command) => ["setup", "agent", "bash"].includes(command!)),
    ["setup"],
  );
  assert.equal(result.setup?.status, "failed");
  assert.equal(result.setup?.exitCode, 3);
  assert.equal(result.agent.status, "skipped");
  assert.equal(result.verifier.status, "skipped");
  assert.equal(result.reward, null);
  assert.equal(result.error, "Harness setup failed (exit code 3; see setup.log)");
  assert.equal(isMeasured(result), false);
  assert.equal(fake.removed(), true);
});

test("a harness without MCP support records an MCP task as a gap before starting anything", async (t) => {
  const { input, started } = await trialInput(
    t,
    fakeHarness({ supportsMcpServers: false }),
    (dir) => fakeTask(dir, [mcpServer]),
  );
  const result = await runTrial(input);

  assert.equal(started(), 0);
  assert.equal(result.agent.status, "skipped");
  assert.equal(result.verifier.status, "skipped");
  assert.equal(result.setup, undefined);
  assert.equal(result.reward, null);
  assert.equal(
    result.error,
    "Harness fake does not configure task MCP servers, so task fake-task (mcp_servers: d0-fixture) " +
      "was not run and is not a measurement. Use a harness that configures them.",
  );
  assert.equal(isMeasured(result), false);
  // Persisted like any trial, so a resumed job keeps the gap instead of retrying it.
  assert.deepEqual(JSON.parse(await readFile(join(input.dir, "trial.json"), "utf8")), result);
});

test("the MCP gap applies only to MCP tasks and only to harnesses without MCP support", async (t) => {
  const plain = fakeEnvironment();
  const noMcp = await trialInput(
    t,
    fakeHarness({ supportsMcpServers: false }),
    fakeTask,
    plain.environment,
  );
  assert.equal((await runTrial(noMcp.input)).reward, 1);
  assert.equal(noMcp.started(), 1);

  const withMcp = fakeEnvironment();
  const mcp = await trialInput(
    t,
    fakeHarness(),
    (dir) => fakeTask(dir, [mcpServer]),
    withMcp.environment,
  );
  const result = await runTrial(mcp.input);
  assert.equal(mcp.started(), 1);
  assert.equal(result.reward, 1);
  assert.equal(result.error, undefined);
});

function separateTask(dir: string): Task {
  return {
    ...fakeTask(dir),
    verifier: {
      mode: "separate",
      environment: { dockerfileDir: join(dir, "tests"), network: false },
      collect: [{ command: "git diff > /logs/artifacts/model.patch", timeoutMs: 60_000 }],
    },
    artifacts: [
      { source: "/logs/artifacts/model.patch", destination: "logs/artifacts/model.patch" },
    ],
  };
}

/** A fresh verifier container: records uploads and execs, and grades with both reward files. */
function fakeVerifier(exitCode = 0) {
  const execs: { command: string; options: ExecOptions | undefined }[] = [];
  const uploads: [string, string][] = [];
  let removed = false;
  const environment: Environment = {
    async exec(command, options) {
      execs.push({ command, options });
      const result: ProcessResult = {
        exitCode: 0,
        timedOut: false,
        aborted: false,
        stdout: "",
        stderr: "",
      };
      if (command === "pwd") return { ...result, stdout: "/verify\n" };
      if (command.startsWith("bash /tests/test.sh")) return { ...result, exitCode };
      return result;
    },
    async upload(hostPath, containerPath) {
      uploads.push([hostPath, containerPath]);
    },
    async download(containerPath, hostPath) {
      if (containerPath !== "/logs/verifier") return false;
      await mkdir(join(hostPath, "verifier"), { recursive: true });
      await writeFile(
        join(hostPath, "verifier", "reward.json"),
        JSON.stringify({ reward: 1, f2p: 0.5 }),
      );
      await writeFile(join(hostPath, "verifier", "reward.txt"), "0\n");
      return true;
    },
    async remove() {
      removed = true;
    },
  };
  return { environment, execs, uploads, removed: () => removed };
}

/** The agent's container for a separate verifier: serves /logs/artifacts and never grades. */
function separateAgentEnvironment(collectExit = 0) {
  const fake = fakeEnvironment();
  const exec = fake.environment.exec;
  const download = fake.environment.download;
  fake.environment.exec = async (command, options) =>
    command.startsWith("git diff")
      ? { ...(await exec(command, options)), exitCode: collectExit }
      : exec(command, options);
  fake.environment.download = async (containerPath, hostPath, signal) => {
    if (containerPath === "/logs/verifier")
      throw new Error("the agent's container is never graded");
    if (containerPath === "/logs/artifacts") {
      await mkdir(join(hostPath, "artifacts"), { recursive: true });
      await writeFile(join(hostPath, "artifacts", "model.patch"), "diff\n");
      return true;
    }
    if (containerPath === "/logs/artifacts/model.patch") {
      await writeFile(hostPath, "diff\n");
      return true;
    }
    return download(containerPath, hostPath, signal);
  };
  return fake;
}

test("a separate verifier grades collected artifacts in its own container and reads reward.json first", async (t) => {
  const agentEnv = separateAgentEnvironment();
  const verifier = fakeVerifier();
  const { input } = await trialInput(t, fakeHarness(), separateTask, agentEnv.environment);
  const result = await runTrial({
    ...input,
    startVerifierEnvironment: async () => verifier.environment,
  });

  const agentOrder = commands(agentEnv.execs);
  assert.ok(agentOrder.indexOf("agent") < agentOrder.indexOf("git"), agentOrder.join(","));
  assert.equal(agentOrder.includes("bash"), false, "the agent's container never runs the verifier");
  const collect = agentEnv.execs.find((exec) => exec.command.startsWith("git diff"))!;
  assert.deepEqual(
    { cwd: collect.options?.cwd, timeoutMs: collect.options?.timeoutMs },
    { cwd: "/app", timeoutMs: 60_000 },
  );

  const grade = verifier.execs.find((exec) => exec.command === "bash /tests/test.sh")!;
  assert.deepEqual(
    { cwd: grade.options?.cwd, timeoutMs: grade.options?.timeoutMs },
    { cwd: "/verify", timeoutMs: 45_000 },
  );
  const targets = verifier.uploads.map(([, target]) => target);
  assert.ok(targets.includes("/logs/artifacts"), targets.join(","));
  assert.ok(targets.includes("/logs/artifacts/model.patch"), targets.join(","));
  assert.equal(targets.includes("/tests"), false, "an image built from tests/ already owns /tests");
  assert.equal(
    verifier.uploads.find(([, target]) => target === "/logs/artifacts/model.patch")![0],
    join(input.dir, "artifacts", "logs", "artifacts", "model.patch"),
  );

  assert.equal(result.reward, 1);
  assert.equal(result.verifier.status, "completed");
  assert.equal(result.error, undefined);
  assert.equal(isMeasured(result), true);
  assert.equal(verifier.removed(), true);
  assert.equal(agentEnv.removed(), true);
});

test("a failed collect hook makes the trial a gap and never starts a verifier", async (t) => {
  const agentEnv = separateAgentEnvironment(2);
  let verifierStarted = false;
  const { input } = await trialInput(t, fakeHarness(), separateTask, agentEnv.environment);
  const result = await runTrial({
    ...input,
    startVerifierEnvironment: async () => {
      verifierStarted = true;
      return fakeVerifier().environment;
    },
  });
  assert.equal(verifierStarted, false);
  assert.equal(result.reward, null);
  assert.equal(result.verifier.status, "skipped");
  assert.match(result.error ?? "", /verifier\.collect\[0\] failed \(exit code 2\)/u);
  assert.equal(isMeasured(result), false);
});

test("reward.json scores its reward key or its only key; malformed or ambiguous JSON records no reward", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-reward-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reward = async (files: Record<string, string>) => {
    const verifierDir = await mkdtemp(join(dir, "v-"));
    for (const [name, text] of Object.entries(files))
      await writeFile(join(verifierDir, name), text);
    return readReward(verifierDir);
  };
  assert.equal(
    await reward({ "reward.json": '{"reward": 0.5, "f2p": 1}', "reward.txt": "1" }),
    0.5,
  );
  assert.equal(await reward({ "reward.json": '{"score": 1}' }), 1);
  assert.equal(await reward({ "reward.json": '{"a": 1, "b": 0}', "reward.txt": "1" }), null);
  assert.equal(await reward({ "reward.json": "not json", "reward.txt": "1" }), null);
  assert.equal(await reward({ "reward.json": '{"reward": "1"}' }), null);
  assert.equal(await reward({ "reward.txt": "0\n" }), 0);
  // As in Harbor, a verifier's own failure sentinel is a reward, not a missing one.
  assert.equal(await reward({ "reward.txt": "-1\n" }), -1);
  assert.equal(await reward({}), null);
});

test("runTrial names task MCP tools in overhead by the task's servers, whatever spelling the harness used", async (t) => {
  const fake = fakeEnvironment(
    {},
    {
      status: "completed",
      usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0 },
      overhead: {
        firstStepInputTokens: 10,
        modelSteps: 2,
        toolCalls: { bash: 1, mcp_d0_fixture_fixture_execute_sql: 2 },
      },
    },
  );
  const { input } = await trialInput(
    t,
    fakeHarness(),
    (dir) => fakeTask(dir, [mcpServer]),
    fake.environment,
  );
  const result = await runTrial(input);
  assert.deepEqual(result.overhead, {
    firstStepInputTokens: 10,
    modelSteps: 2,
    toolCalls: { bash: 1, "d0-fixture.fixture_execute_sql": 2 },
  });
});

test("runTrial executes task environment/setup.sh with EVE_PACKAGE_SPEC before harness without provider credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-task-setup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const taskDir = join(dir, "task");
  await mkdir(join(taskDir, "environment"), { recursive: true });
  await mkdir(join(taskDir, "tests"), { recursive: true });
  await writeFile(join(taskDir, "environment", "setup.sh"), "#!/bin/bash\nexit 0\n");
  await writeFile(join(taskDir, "tests", "test.sh"), "#!/bin/bash\nexit 0\n");
  const tarball = join(dir, "eve.tgz");
  await writeFile(tarball, "stub-tarball");

  const uploads: { hostPath: string; containerPath: string }[] = [];
  const fake = fakeEnvironment();
  const wrappedEnv: Environment = {
    ...fake.environment,
    async upload(hostPath, containerPath) {
      uploads.push({ hostPath, containerPath });
    },
  };
  const task: Task = {
    ...fakeTask(taskDir),
    environment: {
      dockerfileDir: join(taskDir, "environment"),
      setupScript: join(taskDir, "environment", "setup.sh"),
      subjectEve: true,
      allowInternet: true,
      env: { TASK_FLAG: "1" },
    },
    verifier: { mode: "shared", collect: [], sharedGraders: true },
  };
  const result = await runTrial({
    task,
    attempt: 1,
    harness: fakeHarness(),
    bundle: { dir: "/bundle" },
    model: "m",
    subjectEve: { spec: "file:/tmp/eve-subject/eve.tgz", tarballPath: tarball },
    forwardEnv: { AI_GATEWAY_API_KEY: "secret-key" },
    job: "job",
    dir: join(dir, "trial"),
    signal: new AbortController().signal,
    startEnvironment: async () => wrappedEnv,
  });

  assert.equal(result.reward, 1);
  const setupCallIndex = fake.execs.findIndex(
    (entry) => entry.command === "bash /tmp/eve-task-setup/setup.sh",
  );
  const harnessSetupIndex = fake.execs.findIndex((entry) => entry.command.startsWith("setup "));
  assert.ok(setupCallIndex >= 0 && setupCallIndex < harnessSetupIndex);
  assert.deepEqual(fake.execs[setupCallIndex]!.options?.env, {
    TASK_FLAG: "1",
    EVE_PACKAGE_SPEC: "file:/tmp/eve-subject/eve.tgz",
  });
  assert.ok(
    uploads.some((u) => u.hostPath === tarball && u.containerPath === "/tmp/eve-subject/eve.tgz"),
  );
  assert.ok(uploads.some((u) => u.containerPath === "/graders"));
});

test("runTrial skips uploading shared /graders when verifier.sharedGraders is not set", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-no-graders-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const taskDir = join(dir, "task");
  await mkdir(join(taskDir, "environment"), { recursive: true });
  await mkdir(join(taskDir, "tests"), { recursive: true });
  await writeFile(join(taskDir, "tests", "test.sh"), "#!/bin/bash\nexit 0\n");

  const uploads: { hostPath: string; containerPath: string }[] = [];
  const fake = fakeEnvironment();
  const wrappedEnv: Environment = {
    ...fake.environment,
    async upload(hostPath, containerPath) {
      uploads.push({ hostPath, containerPath });
    },
  };
  const result = await runTrial({
    task: fakeTask(taskDir),
    attempt: 1,
    harness: fakeHarness(),
    bundle: { dir: "/bundle" },
    model: "m",
    forwardEnv: {},
    job: "job",
    dir: join(dir, "trial"),
    signal: new AbortController().signal,
    startEnvironment: async () => wrappedEnv,
  });

  assert.equal(result.reward, 1);
  assert.ok(!uploads.some((u) => u.containerPath === "/graders"));
  assert.ok(!fake.execs.some((entry) => entry.command.includes("/graders")));
});
