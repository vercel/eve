import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hashInputs } from "./bundle.ts";
import { agentTimeoutFailure } from "./agent-deadline.ts";
import { NODE_VERSION } from "./node-runtime.ts";
import { exited } from "./test-processes.ts";

import {
  createCodexHarness,
  deriveCodexResult,
  mapCodexModel,
  renderCodexConfig,
} from "./codex.ts";

test("passes AI Gateway model identifiers through unchanged", () => {
  assert.equal(mapCodexModel("openai/gpt-5.4"), "openai/gpt-5.4");
  assert.equal(mapCodexModel("google/gemini-3.8-flash"), "google/gemini-3.8-flash");
  assert.equal(mapCodexModel("anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
});

test("passes task MCP servers as JSON into the container environment", () => {
  const harness = createCodexHarness({ reasoning: "high" });
  assert.deepEqual(
    harness.env({
      model: "openai/gpt-5.4",
      installDir: "/installed-agent",
      instructionPath: "/installed-agent/instruction.md",
      taskWorkdir: "/app",
      logsDir: "/logs/agent",
      mcpServers: [
        {
          name: "task-api",
          transport: "streamable-http",
          url: "http://task-api:8080/mcp",
          args: [],
        },
        { name: "ignored", transport: "stdio", url: "command", args: [] },
      ],
    }),
    {
      CODEX_INSTRUCTION_PATH: "/installed-agent/instruction.md",
      CODEX_LOGS_DIR: "/logs/agent",
      CODEX_MODEL: "openai/gpt-5.4",
      CODEX_MCP_SERVERS: JSON.stringify([
        {
          name: "task-api",
          transport: "streamable-http",
          url: "http://task-api:8080/mcp",
          args: [],
        },
        { name: "ignored", transport: "stdio", url: "command", args: [] },
      ]),
      CODEX_TASK_WORKDIR: "/app",
      CODEX_REASONING_EFFORT: "high",
    },
  );
});

test("passes the job's reasoning level to the runner", () => {
  const ctx = {
    model: "m",
    installDir: "/i",
    instructionPath: "/i/p",
    taskWorkdir: "/app",
    logsDir: "/l",
    mcpServers: [],
  };
  for (const reasoning of ["low", "medium", "high"] as const)
    assert.equal(createCodexHarness({ reasoning }).env(ctx).CODEX_REASONING_EFFORT, reasoning);
});

test("renders a per-run Codex config with the requested reasoning and streamable HTTP servers", () => {
  assert.equal(
    renderCodexConfig(
      [
        {
          name: "task-api",
          transport: "streamable-http",
          url: 'http://task-api:8080/mcp?label="quoted"',
          args: [],
        },
        { name: "ignored", transport: "stdio", url: "command", args: [] },
      ],
      "high",
    ),
    'model_provider = "eve-bench-gateway"\n' +
      'openai_base_url = "https://ai-gateway.vercel.sh/v1"\n' +
      'model_reasoning_effort = "high"\n' +
      "allow_login_shell = false\n" +
      "\n[shell_environment_policy]\n" +
      'exclude = ["AI_GATEWAY_API_KEY","OPENAI_API_KEY","ANTHROPIC_API_KEY","VERCEL_OIDC_TOKEN"]\n' +
      '\n[model_providers.eve-bench-gateway]\nname = "eve-bench-gateway"\n' +
      'base_url = "https://ai-gateway.vercel.sh/v1"\nwire_api = "responses"\n' +
      'env_key = "AI_GATEWAY_API_KEY"\nrequires_openai_auth = false\n' +
      "\n[mcp_servers.task-api]\n" +
      'url = "http://task-api:8080/mcp?label=\\\"quoted\\\""\n',
  );
});

test("renders the reasoning level it is given and omits it when unset", () => {
  assert.match(renderCodexConfig([], "low"), /^model_reasoning_effort = "low"$/m);
  assert.match(renderCodexConfig([], "medium"), /^model_reasoning_effort = "medium"$/m);
  assert.doesNotMatch(renderCodexConfig([]), /model_reasoning_effort/);
});

test("rejects unsafe streamable HTTP MCP server names and URLs", () => {
  assert.throws(
    () =>
      renderCodexConfig([
        { name: "not.safe", transport: "streamable-http", url: "https://mcp.example", args: [] },
      ]),
    /names must contain/,
  );
  assert.throws(
    () =>
      renderCodexConfig([
        { name: "mcp", transport: "streamable-http", url: "file:///etc/passwd", args: [] },
      ]),
    /must be an HTTP\(S\) URL/,
  );
});

test("derives usage from the final turn.completed event", () => {
  const events = [
    { type: "thread.started", thread_id: "fixture" },
    {
      type: "turn.completed",
      usage: {
        input_tokens: 100,
        cached_input_tokens: 20,
        output_tokens: 30,
      },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

  assert.deepEqual(deriveCodexResult(events, 0), {
    status: "completed",
    exitCode: 0,
    usage: { inputTokens: 100, outputTokens: 30, cachedTokens: 20 },
    reachedModel: true,
  });
});

test("a stream cut off mid-turn still shows Codex reached the model, from its thread items", () => {
  const item = (type: string) =>
    JSON.stringify({ type: "item.completed", item: { id: "item_0", type } });
  for (const type of [
    "agent_message",
    "reasoning",
    "command_execution",
    "file_change",
    "mcp_tool_call",
    "todo_list",
  ]) {
    const events = `${JSON.stringify({ type: "turn.started" })}\n${item(type)}\n`;
    assert.deepEqual(deriveCodexResult(events, 124), {
      status: "failed",
      exitCode: 124,
      reachedModel: true,
    });
  }
  const started = JSON.stringify({
    type: "item.started",
    item: { id: "item_1", type: "command_execution", status: "in_progress" },
  });
  assert.equal(deriveCodexResult(started, 124).reachedModel, true);
  // Error items and turns without output are no evidence of a model response.
  assert.equal(
    deriveCodexResult(`${item("error")}\n${JSON.stringify({ type: "turn.started" })}`, 1)
      .reachedModel,
    undefined,
  );
  assert.equal(
    deriveCodexResult(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } }),
      0,
    ).reachedModel,
    undefined,
  );
});

test("derives cumulative usage and cost from Codex token_count events", () => {
  const events = `${JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: 321,
          cached_input_tokens: 123,
          output_tokens: 45,
        },
        total_cost: 0.067,
      },
    },
  })}\nnot-json\n`;

  assert.deepEqual(deriveCodexResult(events, 17), {
    status: "failed",
    exitCode: 17,
    usage: { inputTokens: 321, outputTokens: 45, cachedTokens: 123, costUsd: 0.067 },
    reachedModel: true,
  });
});

test("writes a failed result without invented usage when authentication fails early", () => {
  assert.deepEqual(deriveCodexResult("not-json\n", 1), {
    status: "failed",
    exitCode: 1,
  });
});

const codexFailureCases = [
  {
    event: { type: "error", message: "Unauthorized" },
    failure: { type: "error", message: "Unauthorized" },
  },
  {
    event: {
      type: "turn.failed",
      error: {
        type: "unsupported_model",
        message: "Responses unavailable",
        headers: { authorization: "omit-header" },
        body: "omit-body",
      },
    },
    failure: { type: "unsupported_model", message: "Responses unavailable" },
  },
  {
    event: { type: "turn.failed", error: { message: "Model request failed" } },
    failure: { type: "turn.failed", message: "Model request failed" },
  },
  {
    event: { type: "event_msg", payload: { type: "error", message: "Connection failed" } },
    failure: { type: "error", message: "Connection failed" },
  },
];

test("Codex retains only structured error type/message, without inventing usage", () => {
  for (const { event, failure } of codexFailureCases) {
    assert.deepEqual(deriveCodexResult(`raw transcript\n${JSON.stringify(event)}\nnull\n`, 1), {
      status: "failed",
      exitCode: 1,
      failure,
    });
  }
  for (const error of [null, [], { message: {} }, { message: " " }]) {
    assert.deepEqual(deriveCodexResult(JSON.stringify({ type: "turn.failed", error }), 1), {
      status: "failed",
      exitCode: 1,
    });
  }
  assert.equal(deriveCodexResult(JSON.stringify(codexFailureCases[0]!.event), 0).status, "failed");
  const recovered = `${JSON.stringify(codexFailureCases[0]!.event)}\n${JSON.stringify({ type: "turn.completed" })}`;
  assert.deepEqual(deriveCodexResult(recovered, 0), { status: "completed", exitCode: 0 });
});

test("generated Codex runner writes Gateway config and structured result using a local fake CLI", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codex-generated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Network forbidden in generated-runner test");
  });
  const cacheDir = join(root, "cache");
  for (const arch of ["x64", "arm64"]) {
    const dir = join(cacheDir, `node-v${NODE_VERSION}`, arch);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "node"), "unused test runtime");
  }
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "npm"),
    '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CODEX_TEST_INSTALL_LOG"\n',
    { mode: 0o755 },
  );
  const oldPath = process.env.PATH;
  const oldLog = process.env.CODEX_TEST_INSTALL_LOG;
  process.env.PATH = bin;
  process.env.CODEX_TEST_INSTALL_LOG = join(root, "npm-args");
  const harness = createCodexHarness({ reasoning: "low" });
  const model = "google/gemini-3.8-flash";
  const bundle = await (async () => {
    try {
      return await harness.prepare({ cacheDir, model, mcpServers: [], taskDirs: [] });
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldLog === undefined) delete process.env.CODEX_TEST_INSTALL_LOG;
      else process.env.CODEX_TEST_INSTALL_LOG = oldLog;
    }
  })();
  const npmArgs = await readFile(join(root, "npm-args"), "utf8");
  assert.equal(npmArgs.split("@openai/codex@0.154.0").length - 1, 2);
  assert.match(npmArgs, /--before=2026-09-11T00:00:00Z/);
  const runner = await readFile(join(bundle.dir, "runner.mjs"), "utf8");
  const runSh = await readFile(join(bundle.dir, "run.sh"), "utf8");
  const keyFor = async (source: string, reasoning = "low") =>
    (
      await hashInputs("codex", "0.154.0", NODE_VERSION, `reasoning:${reasoning}`, runSh, source)
    ).slice(0, 16);
  assert.equal(bundle.provenance?.key, await keyFor(runner));
  assert.notEqual(bundle.provenance?.key, await keyFor(runner, "high"));
  assert.equal(bundle.provenance?.reasoningEffort, "low");
  assert.deepEqual(bundle.settings, {
    version: "0.154.0",
    reasoning: "low",
    nodeVersion: NODE_VERSION,
    usageSemantics: 2,
  });
  assert.notEqual(
    bundle.provenance?.key,
    await keyFor(runner.replace('wire_api = "responses"', 'wire_api = "changed"')),
  );
  assert.notEqual(
    bundle.provenance?.key,
    await keyFor(
      runner.replace("failure = { type, message: error.message }", "failure = undefined"),
    ),
  );
  assert.equal(
    (await harness.prepare({ cacheDir, model, mcpServers: [], taskDirs: [] })).dir,
    bundle.dir,
  );

  await cp(bundle.arch!.x64, join(bundle.dir, "arch"), { recursive: true });
  const cliDir = join(bundle.dir, "arch/app/node_modules/@openai/codex/bin");
  await mkdir(cliDir, { recursive: true });
  await writeFile(
    join(cliDir, "codex.js"),
    `
const fs = require("node:fs");
fs.writeFileSync(process.env.CODEX_TEST_ARGS, JSON.stringify(process.argv.slice(2)));
process.stdout.write(fs.readFileSync(process.env.CODEX_TEST_EVENTS));
if (process.env.CODEX_TEST_ANSWER) fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], process.env.CODEX_TEST_ANSWER);
process.exitCode = Number(process.env.CODEX_TEST_EXIT);
if (process.env.CODEX_TEST_SIGNAL) process.kill(process.pid, process.env.CODEX_TEST_SIGNAL);
if (process.env.CODEX_TEST_HELPER_PID) {
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.CODEX_TEST_HELPER_PID, String(helper.pid));
  setInterval(() => {}, 1000);
}
`,
  );
  const home = join(root, "home");
  const logsDir = join(root, "logs");
  const taskWorkdir = join(root, "task");
  await Promise.all([home, logsDir, taskWorkdir].map((dir) => mkdir(dir)));
  const instructionPath = join(root, "instruction.md");
  await writeFile(instructionPath, "Solve the fixture");
  const mcpServers = [
    { name: "task-api", transport: "streamable-http", url: "http://task-api:8080/mcp", args: [] },
    { name: "ignored", transport: "stdio", url: "command", args: [] },
  ];
  const usage = { inputTokens: 10, outputTokens: 2, cachedTokens: 3 };
  const cases = [
    ...codexFailureCases.map(({ event, failure }) => ({
      events: `raw transcript\n${JSON.stringify(event)}\n`,
      exitCode: 7,
      expected: { status: "failed", exitCode: 7, failure },
      answer: "",
    })),
    { events: "not-json\n", exitCode: 1, expected: { status: "failed", exitCode: 1 }, answer: "" },
    {
      events: JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 },
      }),
      exitCode: 0,
      expected: { status: "completed", exitCode: 0, usage, reachedModel: true },
      answer: '{"n": 1}',
    },
  ];
  for (const { events, exitCode, expected, answer } of cases) {
    const eventsPath = join(root, "fixture.ndjson");
    await writeFile(eventsPath, events);
    const child = spawnSync(process.execPath, [join(bundle.dir, "runner.mjs")], {
      encoding: "utf8",
      env: {
        ...harness.env({
          model,
          installDir: bundle.dir,
          instructionPath,
          logsDir,
          taskWorkdir,
          mcpServers,
        }),
        CODEX_HOME: home,
        CODEX_INSTALL_DIR: bundle.dir,
        AI_GATEWAY_API_KEY: "fake-test-key",
        CODEX_TEST_ARGS: join(root, "args.json"),
        CODEX_TEST_EVENTS: eventsPath,
        CODEX_TEST_EXIT: String(exitCode),
        CODEX_TEST_ANSWER: answer,
      },
    });
    assert.equal(child.status, exitCode, child.stderr);
    const result = JSON.parse(await readFile(join(logsDir, "result.json"), "utf8"));
    assert.deepEqual(result, expected);
    assert.deepEqual(result, deriveCodexResult(events, exitCode));
    // Without a final message the answer is empty, so answer-graded tasks score 0.
    assert.equal(await readFile(join(taskWorkdir, "answer.json"), "utf8"), answer);
  }
  // At the deadline Codex and what it started are killed; result.json keeps the usage reported so far.
  const eventsPath = join(root, "fixture.ndjson");
  await writeFile(
    eventsPath,
    `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 } })}\n`,
  );
  const helperPidPath = join(root, "helper.pid");
  const started = Date.now();
  const stopped = spawnSync(process.execPath, [join(bundle.dir, "runner.mjs")], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...harness.env({
        model,
        installDir: bundle.dir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers,
        agentTimeoutMs: 4_000,
      }),
      CODEX_HOME: home,
      CODEX_INSTALL_DIR: bundle.dir,
      AI_GATEWAY_API_KEY: "fake-test-key",
      CODEX_TEST_ARGS: join(root, "args.json"),
      CODEX_TEST_EVENTS: eventsPath,
      CODEX_TEST_EXIT: "0",
      CODEX_TEST_HELPER_PID: helperPidPath,
    },
  });
  // The fake Codex set exit code 0 before hanging; a run stopped at its deadline reports 124 regardless.
  assert.equal(stopped.status, 124, stopped.stderr);
  assert.ok(Date.now() - started >= 2_900);
  assert.deepEqual(JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")), {
    status: "failed",
    exitCode: 124,
    usage,
    reachedModel: true,
    failure: agentTimeoutFailure(),
  });
  assert.equal(await readFile(join(taskWorkdir, "answer.json"), "utf8"), "");
  assert.equal(await exited(Number(await readFile(helperPidPath, "utf8"))), true);

  // A Codex killed by a signal reports 128 + the signal number, as a shell or the supervisors do.
  // Its answer.json cannot be written (the agent left a directory there), but result.json keeps the usage.
  await rm(join(taskWorkdir, "answer.json"));
  await mkdir(join(taskWorkdir, "answer.json"));
  const killed = spawnSync(process.execPath, [join(bundle.dir, "runner.mjs")], {
    encoding: "utf8",
    env: {
      ...harness.env({
        model,
        installDir: bundle.dir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers,
      }),
      CODEX_HOME: home,
      CODEX_INSTALL_DIR: bundle.dir,
      AI_GATEWAY_API_KEY: "fake-test-key",
      CODEX_TEST_ARGS: join(root, "args.json"),
      CODEX_TEST_EVENTS: eventsPath,
      CODEX_TEST_EXIT: "0",
      CODEX_TEST_ANSWER: '{"n": 1}',
      CODEX_TEST_SIGNAL: "SIGTERM",
    },
  });
  assert.equal(killed.status, 143, killed.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")), {
    status: "failed",
    exitCode: 143,
    usage,
    reachedModel: true,
  });
  assert.match(killed.stderr, /\[eve-bench\] could not write answer\.json/);
  await rm(join(taskWorkdir, "answer.json"), { recursive: true });

  const config = await readFile(join(home, "config.toml"), "utf8");
  assert.equal(config, renderCodexConfig(mcpServers, "low"));
  assert.match(config, /model_provider = "eve-bench-gateway"/);
  assert.match(config, /wire_api = "responses"/);
  assert.match(config, /env_key = "AI_GATEWAY_API_KEY"/);
  assert.match(config, /model_reasoning_effort = "low"/);
  assert.match(config, /^allow_login_shell = false$/m);
  assert.match(config, /^\[shell_environment_policy\]\nexclude = \["AI_GATEWAY_API_KEY",/m);
  assert.doesNotMatch(config, /fake-test-key|ignored/);
  assert.deepEqual(await readdir(home), ["config.toml"]);
  const args: string[] = JSON.parse(await readFile(join(root, "args.json"), "utf8"));
  assert.equal(args[args.indexOf("--model") + 1], model);
  assert.equal(args[args.indexOf("-C") + 1], taskWorkdir);
  assert.equal(args.at(-1), "Solve the fixture");

  const rejected = spawnSync(process.execPath, [join(bundle.dir, "runner.mjs")], {
    encoding: "utf8",
    env: {
      ...harness.env({
        model,
        installDir: bundle.dir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers,
      }),
      CODEX_HOME: home,
      CODEX_INSTALL_DIR: bundle.dir,
      AI_GATEWAY_API_KEY: "fake-test-key",
      CODEX_REASONING_EFFORT: "xhigh",
    },
  });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Unsupported Codex reasoning value/);
});
