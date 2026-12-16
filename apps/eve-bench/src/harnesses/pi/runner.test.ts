import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { agentBudgetEnv, agentTimeoutFailure } from "../agent-deadline.ts";
import { exited } from "../test-processes.ts";
import { RUNTIME_SOURCES } from "./prepare.ts";

const exec = promisify(execFile);

// Stands in for the pinned pi bundle: records what each invocation sees, then answers.
const FAKE_PI = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const version = process.argv.includes("--version");
const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
writeFileSync(join(process.env.FAKE_PI_OUT, version ? "version.json" : "agent.json"), JSON.stringify({
  env: process.env,
  argv: process.argv.slice(2),
  mcp: read(join(process.env.PI_CODING_AGENT_DIR, "mcp.json")),
  homeMcp: read(join(process.env.HOME, ".pi/agent/mcp.json")),
}));
if (version) console.log("0.85.1");
else console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }));
`;

async function runPi(options: { mcp: boolean; existingMcp?: string }) {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-pi-runner-"));
  const installDir = join(root, "installed-agent");
  const home = join(root, "root");
  const out = join(root, "out");
  const ctx = {
    model: "deepseek/deepseek-v4",
    installDir,
    instructionPath: join(root, "instruction.md"),
    taskWorkdir: join(root, "app"),
    logsDir: join(root, "logs"),
    mcpServers: options.mcp
      ? [{ name: "fixture", transport: "streamable-http", url: "http://mcp/stream", args: [] }]
      : [],
  };
  await Promise.all([
    mkdir(join(installDir, "arch"), { recursive: true }),
    mkdir(ctx.taskWorkdir, { recursive: true }),
    mkdir(out, { recursive: true }),
    mkdir(home, { recursive: true }),
    writeFile(ctx.instructionPath, "Summarize the logs"),
  ]);
  await writeFile(join(installDir, "arch/fake-pi.mjs"), FAKE_PI);
  await writeFile(join(installDir, "arch/entry.json"), JSON.stringify({ entry: "fake-pi.mjs" }));
  await writeFile(join(home, ".bashrc"), "# image dotfile\n");
  if (options.existingMcp !== undefined) {
    await mkdir(join(home, ".pi/agent"), { recursive: true });
    await writeFile(join(home, ".pi/agent/mcp.json"), options.existingMcp);
  }
  const result = await exec(
    process.execPath,
    [fileURLToPath(new URL("./runner.ts", import.meta.url))],
    {
      cwd: ctx.taskWorkdir,
      timeout: 10_000,
      env: {
        PATH: "/opt/task/bin:/usr/bin:/bin",
        HOME: home,
        TASK_IMAGE_SETTING: "from-image",
        FAKE_PI_OUT: out,
        AI_GATEWAY_API_KEY: "fake-gateway-key",
        VERCEL_OIDC_TOKEN: "fake-oidc",
        EVE_BENCH_CLI_NAME: "pi",
        EVE_BENCH_CLI_OPTIONS: JSON.stringify({ version: "0.85.1" }),
        EVE_BENCH_CLI_CONTEXT: JSON.stringify(ctx),
      },
    },
  ).then(
    () => ({ code: 0, stderr: "" }),
    (error: { code?: number; stderr?: string }) => ({
      code: error.code ?? 1,
      stderr: error.stderr ?? "",
    }),
  );
  const read = async (name: string) =>
    JSON.parse(await readFile(join(out, name), "utf8")) as {
      env: Record<string, string>;
      argv: string[];
      mcp: unknown;
      homeMcp: unknown;
    };
  return { root, home, installDir, ctx, result, read };
}

test("pi and its tools run in the container's env, HOME, and PATH, with credentials only in the agent call", async () => {
  const run = await runPi({ mcp: true });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const version = await run.read("version.json");
    const agent = await run.read("agent.json");
    for (const seen of [version, agent]) {
      assert.equal(seen.env.HOME, run.home);
      assert.equal(seen.env.PATH, "/opt/task/bin:/usr/bin:/bin");
      assert.equal(seen.env.TASK_IMAGE_SETTING, "from-image");
      assert.equal(seen.env.VERCEL_OIDC_TOKEN, undefined);
      assert.ok(!Object.keys(seen.env).some((key) => key.startsWith("EVE_BENCH_CLI_")));
      assert.ok(!Object.keys(seen.env).some((key) => key.startsWith("XDG_")));
      assert.match(seen.env.PI_CODING_AGENT_DIR!, /\/installed-agent\/\.cli-runtime-[^/]+\/pi$/);
    }
    assert.equal(version.env.AI_GATEWAY_API_KEY, undefined);
    assert.equal(version.env.OPENAI_API_KEY, undefined);
    assert.equal(agent.env.AI_GATEWAY_API_KEY, "fake-gateway-key");
    assert.equal(agent.env.OPENAI_API_KEY, "fake-gateway-key");
    // pi's built-in MCP reads the servers from its runtime agent directory; the task's HOME is untouched.
    assert.deepEqual(agent.mcp, {
      mcpServers: {
        fixture: { type: "streamable-http", url: "http://mcp/stream", exposure: "direct" },
      },
    });
    assert.equal(agent.homeMcp, null);
    await assert.rejects(stat(join(run.home, ".pi")), { code: "ENOENT" });
    assert.deepEqual((await readdir(run.home)).sort(), [".bashrc"]);
    assert.equal(await readFile(join(run.ctx.taskWorkdir, "answer.json"), "utf8"), "done");
    assert.ok(!(await readdir(run.installDir)).some((name) => name.startsWith(".cli-runtime-")));
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("pi without MCP servers writes nothing under the task's HOME", async () => {
  const run = await runPi({ mcp: false });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual((await run.read("agent.json")).mcp, { mcpServers: {} });
    assert.deepEqual(await readdir(run.home), [".bashrc"]);
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

test("pi leaves an MCP config the task image provides in HOME alone and reads only its own", async () => {
  const run = await runPi({ mcp: true, existingMcp: '{"mcpServers":{"image":{}}}' });
  try {
    assert.equal(run.result.code, 0, run.result.stderr);
    const agent = await run.read("agent.json");
    assert.deepEqual(Object.keys((agent.mcp as { mcpServers: object }).mcpServers), ["fixture"]);
    assert.equal(
      await readFile(join(run.home, ".pi/agent/mcp.json"), "utf8"),
      '{"mcpServers":{"image":{}}}',
    );
  } finally {
    await rm(run.root, { recursive: true, force: true });
  }
});

const usage = { inputTokens: 14, outputTokens: 2, cachedTokens: 3 };
// The fake's one streamed assistant message is one step; a run stopped at its deadline keeps it.
const overhead = { firstStepInputTokens: 14, modelSteps: 1, toolCalls: {} };

async function runPiWithDeadline(options: {
  agentTimeoutMs?: number;
  hang: boolean;
  silent?: boolean;
  answerIsDirectory?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "pi-runner-"));
  const installDir = join(root, "install");
  const logsDir = join(root, "logs");
  const taskWorkdir = join(root, "task");
  await Promise.all(
    [join(installDir, "arch"), logsDir, taskWorkdir].map((dir) => mkdir(dir, { recursive: true })),
  );
  if (options.answerIsDirectory) await mkdir(join(taskWorkdir, "answer.json"));
  await writeFile(join(installDir, "instruction.md"), "Solve the fixture");
  await writeFile(join(installDir, "arch", "entry.json"), JSON.stringify({ entry: "cli.mjs" }));
  if (options.hang) await writeFile(join(installDir, "arch", "hang"), "");
  if (options.silent) await writeFile(join(installDir, "arch", "silent"), "");
  // The fake reads its controls from next to itself, independent of the env the runner forwards.
  await writeFile(
    join(installDir, "arch", "cli.mjs"),
    `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("0.85.1");
  process.exit(0);
}
const usage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 1 };
const message = { role: "assistant", content: [{ type: "text", text: "partial" }], usage };
if (!existsSync(new URL("./silent", import.meta.url))) process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
if (existsSync(new URL("./hang", import.meta.url))) {
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(new URL("./helper.pid", import.meta.url), String(helper.pid));
  setInterval(() => {}, 1000);
}
`,
  );
  const ctx: {
    model: string;
    installDir: string;
    instructionPath: string;
    taskWorkdir: string;
    logsDir: string;
    mcpServers: never[];
    agentTimeoutMs?: number;
  } = {
    model: "openai/gpt-5.4",
    installDir,
    instructionPath: join(installDir, "instruction.md"),
    taskWorkdir,
    logsDir,
    mcpServers: [],
  };
  if (options.agentTimeoutMs) ctx.agentTimeoutMs = options.agentTimeoutMs;
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./runner.ts", import.meta.url))],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        ...agentBudgetEnv(ctx),
        AI_GATEWAY_API_KEY: "fake-test-key",
        EVE_BENCH_CLI_NAME: "pi",
        EVE_BENCH_CLI_OPTIONS: JSON.stringify({ version: "0.85.1" }),
        EVE_BENCH_CLI_CONTEXT: JSON.stringify(ctx),
      },
    },
  );
  const read = (path: string) => readFile(path, "utf8");
  return {
    child,
    result: JSON.parse(await read(join(logsDir, "result.json")).catch(() => "null")),
    runtime: JSON.parse(await read(join(logsDir, "cli-runtime.json"))),
    answer: options.answerIsDirectory ? undefined : await read(join(taskWorkdir, "answer.json")),
    helperPid: options.hang
      ? Number(await read(join(installDir, "arch", "helper.pid")))
      : undefined,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("pi runner completes as before when the CLI finishes before its deadline", async (t) => {
  for (const agentTimeoutMs of [undefined, 60_000]) {
    const run = await runPiWithDeadline({ agentTimeoutMs, hang: false });
    t.after(run.cleanup);
    assert.equal(run.child.status, 0, run.child.stderr);
    assert.deepEqual(run.result, { usage, reachedModel: true, overhead });
    assert.equal(run.runtime.failure, undefined);
    assert.equal(run.answer, "partial");
  }
});

test("pi runner writes an empty answer and no result when the CLI produced no assistant message", async (t) => {
  const run = await runPiWithDeadline({ hang: false, silent: true });
  t.after(run.cleanup);
  assert.equal(run.child.status, 0, run.child.stderr);
  assert.equal(run.result, null);
  assert.equal(run.answer, "");
});

test("pi runner reports a logs directory it cannot create and still writes an empty answer", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskWorkdir = join(root, "task");
  await mkdir(taskWorkdir);
  await writeFile(join(root, "file"), "");
  const ctx = {
    model: "openai/gpt-5.4",
    installDir: root,
    instructionPath: join(root, "instruction.md"),
    taskWorkdir,
    logsDir: join(root, "file", "logs"),
    mcpServers: [],
  };
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./runner.ts", import.meta.url))],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        AI_GATEWAY_API_KEY: "fake-test-key",
        EVE_BENCH_CLI_NAME: "pi",
        EVE_BENCH_CLI_OPTIONS: JSON.stringify({ version: "0.85.1" }),
        EVE_BENCH_CLI_CONTEXT: JSON.stringify(ctx),
      },
    },
  );
  assert.equal(child.status, 1);
  assert.equal(
    child.stderr.trim(),
    `[eve-bench] CLI logs directory ${ctx.logsDir} could not be created.`,
  );
  assert.equal(await readFile(join(taskWorkdir, "answer.json"), "utf8"), "");
});

test(
  "pi runner stops the CLI at its deadline and keeps the usage it streamed",
  { timeout: 20_000 },
  async (t) => {
    const run = await runPiWithDeadline({ agentTimeoutMs: 4_000, hang: true });
    t.after(run.cleanup);
    const failure = agentTimeoutFailure();
    assert.equal(run.child.status, 124, run.child.stderr);
    assert.deepEqual(run.result, {
      usage,
      reachedModel: true,
      overhead,
      status: "failed",
      failure,
    });
    assert.equal(run.runtime.failure, `pi: ${failure.message}.`);
    assert.equal(run.runtime.signal, "SIGKILL");
    assert.equal(run.answer, "partial");
    assert.equal(await exited(run.helperPid!), true);
  },
);

test(
  "pi runner keeps usage and the timeout in result.json when answer.json cannot be written",
  { timeout: 20_000 },
  async (t) => {
    // The agent left a directory where the answer goes.
    const run = await runPiWithDeadline({
      agentTimeoutMs: 4_000,
      hang: true,
      answerIsDirectory: true,
    });
    t.after(run.cleanup);
    const failure = agentTimeoutFailure();
    assert.equal(run.child.status, 124, run.child.stderr);
    assert.deepEqual(run.result, {
      usage,
      reachedModel: true,
      overhead,
      status: "failed",
      failure,
    });
    assert.equal(run.runtime.failure, `pi: ${failure.message}.`);
    assert.match(run.child.stderr, /\[eve-bench\] could not write .*answer\.json\./);
    assert.equal(await exited(run.helperPid!), true);
  },
);

test("the runner sources pi's bundle copies still load, including the shared deadline helper", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const harnesses = fileURLToPath(new URL("..", import.meta.url));
  for (const source of RUNTIME_SOURCES)
    await cp(join(harnesses, source), join(root, "common", source));
  // An empty context fails only after every import resolved.
  const child = spawnSync(process.execPath, [join(root, "common", "pi", "runner.ts")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, EVE_BENCH_CLI_CONTEXT: "{}" },
  });
  assert.equal(child.status, 1);
  assert.equal(
    child.stderr.trim(),
    "[eve-bench] Invalid CLI runtime context or unwritable logs directory.",
  );
});
