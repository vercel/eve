import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agentTimeoutFailure, SUPERVISE_MJS } from "./agent-deadline.ts";
import { NODE_VERSION } from "./node-runtime.ts";
import {
  createFxHarness,
  deriveFxResult,
  findFxAnswer,
  FX_MCP_MJS,
  fxSettings,
  mapFxModel,
  renderFxMcpConfig,
  RESULT_WRITER,
  RUN_SH,
} from "./fx.ts";
import { exited } from "./test-processes.ts";

/** `fx ask --json` reports, shaped as fx 0.0.18 prints them. */
const report = (fields: object) =>
  JSON.stringify({
    output: "",
    final_output: "",
    exit_code: 0,
    model: "openai/gpt-5.4",
    session_id: "",
    steps: 0,
    tool_calls: [],
    ...fields,
  }) + "\n";
const completed = report({
  output: "probe finished",
  final_output: "probe finished",
  steps: 1,
  tool_calls: [{ name: "shell", status: "success" }],
  usage: { input_tokens: 200, output_tokens: 40, cache_read_tokens: 80, cache_write_tokens: 0 },
});
const rejected = report({
  output: "API request failed · HTTP 400 · invalid_request_error: bad prompt\n",
  exit_code: 1,
  usage: { input_tokens: null, output_tokens: null },
});

test("derives result.json from the fx ask report", () => {
  const warning = "fx ask: failed to save full access acknowledgment: FileNotFound\n";
  const cases = [
    {
      name: "completed run: input already includes cache reads",
      output: completed,
      stderr: warning,
      exitCode: 0,
      expected: {
        status: "completed",
        exitCode: 0,
        usage: { inputTokens: 200, outputTokens: 40, cachedTokens: 80 },
        reachedModel: true,
        overhead: { toolCalls: { shell: 1 } },
      },
    },
    {
      name: "rejected request: the last `fx ask:` line is the reason, and no model answered",
      output: rejected,
      stderr: `${warning}fx ask: API request failed · HTTP 400 · invalid_request_error: bad prompt\n`,
      exitCode: 1,
      expected: {
        status: "failed",
        exitCode: 1,
        failure: {
          type: "fx.error",
          message: "API request failed · HTTP 400 · invalid_request_error: bad prompt",
        },
        overhead: { toolCalls: {} },
      },
    },
    {
      name: "failure after work: usage and tool calls recorded before the error are kept",
      output: report({
        exit_code: 1,
        steps: 3,
        tool_calls: [
          { name: "toolbox", status: "success" },
          { name: "mcp_d0-fixture_fixture_execute_sql", status: "success" },
          { name: "shell", status: "error" },
        ],
        usage: { input_tokens: 50, output_tokens: 5 },
      }),
      stderr: "",
      exitCode: 1,
      expected: {
        status: "failed",
        exitCode: 1,
        usage: { inputTokens: 50, outputTokens: 5, cachedTokens: 0 },
        reachedModel: true,
        overhead: { toolCalls: { toolbox: 1, "mcp_d0-fixture_fixture_execute_sql": 1, shell: 1 } },
      },
    },
    {
      name: "no report, as when the supervisor stops fx: usage is unknown",
      output: "",
      stderr: "",
      exitCode: 124,
      expected: { status: "failed", exitCode: 124 },
    },
  ];
  for (const { name, output, stderr, exitCode, expected } of cases) {
    assert.deepEqual(deriveFxResult(output, stderr, exitCode), expected, name);
  }
  assert.equal(findFxAnswer(completed), "probe finished");
  assert.equal(findFxAnswer(rejected), "");
  assert.equal(findFxAnswer("not json"), undefined);
});

test("records its reasoning level and web tools, so baselines differing in either are not compared", () => {
  assert.deepEqual(fxSettings("0.0.18", "low"), {
    version: "0.0.18",
    reasoning: "low",
    nodeVersion: NODE_VERSION,
    usageSemantics: 2,
    webAccess: true,
  });
});

test("passes AI Gateway model ids through and rejects bare names", () => {
  assert.equal(mapFxModel("anthropic/claude-sonnet-5.5"), "anthropic/claude-sonnet-5.5");
  assert.throws(() => mapFxModel("gpt-5.4"), /provider\/model/);
  assert.throws(
    () => createFxHarness({ version: "0.0.16", reasoning: "high" }),
    /pinned for 0\.0\.18/,
  );
});

const d0Fixture = {
  name: "d0-fixture",
  transport: "streamable-http",
  url: "http://d0-fixture:8000/mcp",
  args: [],
};

test("renders task MCP servers as fx's profile mcp.json and refuses ones fx cannot configure", () => {
  assert.deepEqual(JSON.parse(renderFxMcpConfig([d0Fixture])), {
    mcpServers: { "d0-fixture": { type: "http", url: "http://d0-fixture:8000/mcp" } },
  });
  assert.deepEqual(
    JSON.parse(renderFxMcpConfig([d0Fixture], { "d0-fixture": "http://127.0.0.1:4100/mcp" })),
    {
      mcpServers: { "d0-fixture": { type: "http", url: "http://127.0.0.1:4100/mcp" } },
    },
  );
  assert.throws(() => renderFxMcpConfig([{ ...d0Fixture, transport: "stdio" }]), /streamable-http/);
  assert.throws(() => renderFxMcpConfig([d0Fixture, d0Fixture]), /duplicate/);
  assert.throws(() => renderFxMcpConfig([{ ...d0Fixture, name: "d0 fixture" }]), /server name/);
  assert.throws(
    () => renderFxMcpConfig([{ ...d0Fixture, url: "file:///etc/passwd" }]),
    /HTTP\(S\)/,
  );
});

test("shipped run.sh runs fx ask with the instruction on stdin and records its result", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-fx-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installDir = join(root, "installed-agent");
  await mkdir(join(installDir, "arch"), { recursive: true });
  await writeFile(join(installDir, "run.sh"), RUN_SH, { mode: 0o755 });
  await writeFile(join(installDir, "write-result.mjs"), RESULT_WRITER);
  await writeFile(join(installDir, "supervise.mjs"), SUPERVISE_MJS);
  await writeFile(join(installDir, "fx-mcp.mjs"), FX_MCP_MJS);
  await symlink(process.execPath, join(installDir, "arch", "node"));
  // Stands in for fx: records its arguments, stdin, and credentials, then prints the fixture report.
  await writeFile(
    join(installDir, "arch", "fx"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_FX_DIR/args"
cat > "$FAKE_FX_DIR/stdin"
env | grep -E '^(AI_GATEWAY_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|VERCEL_OIDC_TOKEN|FX_[A-Z_]+)=' | sort > "$FAKE_FX_DIR/env"
if [ -e "$FX_HOME/mcp.json" ]; then cp "$FX_HOME/mcp.json" "$FAKE_FX_DIR/mcp.json"; fi
if [ -n "\${FAKE_FX_HANG:-}" ]; then
  sleep 600 & echo $! > "$FAKE_FX_DIR/helper.pid"
  wait
fi
printf '%s' "$FAKE_FX_OUTPUT"
printf '%s' "$FAKE_FX_STDERR" >&2
exit "$FAKE_FX_EXIT"
`,
    { mode: 0o755 },
  );
  const instructionPath = join(root, "instruction.md");
  await writeFile(instructionPath, 'Fix the "failing" test.\n');
  const harness = createFxHarness({ reasoning: "low" });
  const run = async (
    name: string,
    env: Record<string, string>,
    agentTimeoutMs?: number,
    mcpServers = [] as (typeof d0Fixture)[],
  ) => {
    const dir = join(root, name);
    const logsDir = join(dir, "logs");
    const taskWorkdir = join(dir, "app");
    await mkdir(logsDir, { recursive: true });
    await mkdir(taskWorkdir);
    await mkdir(join(dir, "home"), { recursive: true });
    const ctx = {
      model: "openai/gpt-5.4",
      installDir,
      instructionPath,
      logsDir,
      taskWorkdir,
      mcpServers,
      agentTimeoutMs,
    };
    const child = spawnSync("/bin/sh", [join(installDir, "run.sh")], {
      cwd: taskWorkdir,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: join(dir, "home"),
        ...harness.env(ctx),
        AI_GATEWAY_API_KEY: "gateway-key",
        OPENAI_API_KEY: "openai-key",
        ANTHROPIC_API_KEY: "anthropic-key",
        VERCEL_OIDC_TOKEN: "oidc-token",
        FAKE_FX_DIR: dir,
        FAKE_FX_STDERR: "",
        FAKE_FX_EXIT: "0",
        ...env,
      },
    });
    const read = (path: string) => readFile(join(dir, path), "utf8");
    return {
      status: child.status,
      stderr: child.stderr,
      read,
      result: async () => JSON.parse(await read("logs/result.json")),
    };
  };

  const success = await run("success", { FAKE_FX_OUTPUT: completed });
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual((await success.read("args")).trim().split("\n"), [
    "ask",
    "--json",
    "--no-save",
    "--full-access",
    "--model",
    "openai/gpt-5.4",
    "--effort",
    "low",
  ]);
  assert.equal(await success.read("stdin"), 'Fix the "failing" test.\n');
  // fx would prefer the OIDC token over the gateway key, and needs no provider keys.
  assert.equal(
    await success.read("env"),
    `AI_GATEWAY_API_KEY=gateway-key\nFX_AUTO_UPGRADE=0\nFX_HOME=${join(root, "success", "logs", "fx-home")}\nFX_PROVIDER=gateway\n`,
  );
  assert.deepEqual(await success.result(), deriveFxResult(completed, "", 0));
  assert.equal(await success.read("app/answer.json"), "probe finished");
  assert.equal(await success.read("logs/fx.json"), completed);
  // A task without MCP servers writes no mcp.json and leaves the task's ~/.fx alone.
  await assert.rejects(success.read("mcp.json"), { code: "ENOENT" });

  // fx reads the task's servers from $FX_HOME/mcp.json while it runs, plain HTTP ones at a loopback
  // relay that keeps their path; the file is gone afterwards.
  const mcp = await run("mcp", { FAKE_FX_OUTPUT: completed }, undefined, [d0Fixture]);
  assert.equal(mcp.status, 0, mcp.stderr);
  const config = JSON.parse(await mcp.read("mcp.json"));
  assert.match(config.mcpServers["d0-fixture"].url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal(
    await mcp.read("mcp.json"),
    renderFxMcpConfig([d0Fixture], { "d0-fixture": config.mcpServers["d0-fixture"].url }),
  );
  assert.deepEqual(await mcp.result(), deriveFxResult(completed, "", 0));
  await assert.rejects(mcp.read("logs/fx-home/mcp.json"), { code: "ENOENT" });
  await assert.rejects(mcp.read("home/.fx/mcp.json"), { code: "ENOENT" });
  // A task image that ships its own ~/.fx/mcp.json is left alone; fx reads only its own $FX_HOME.
  await mkdir(join(root, "provided", "home", ".fx"), { recursive: true });
  await writeFile(join(root, "provided", "home", ".fx", "mcp.json"), "{}");
  const provided = await run("provided", { FAKE_FX_OUTPUT: completed }, undefined, [d0Fixture]);
  assert.equal(provided.status, 0, provided.stderr);
  assert.equal(await provided.read("home/.fx/mcp.json"), "{}");
  assert.deepEqual(Object.keys(JSON.parse(await provided.read("mcp.json")).mcpServers), [
    "d0-fixture",
  ]);

  const failure = await run("failure", {
    FAKE_FX_OUTPUT: rejected,
    FAKE_FX_STDERR: "fx ask: API request failed\n",
    FAKE_FX_EXIT: "1",
  });
  assert.equal(failure.status, 1, failure.stderr);
  assert.deepEqual(await failure.result(), {
    status: "failed",
    exitCode: 1,
    failure: { type: "fx.error", message: "API request failed" },
    overhead: { toolCalls: {} },
  });
  assert.equal(await failure.read("app/answer.json"), "");

  // At the deadline the supervisor kills fx and its tools; fx prints no report, so usage is unknown.
  const stopped = await run("stopped", { FAKE_FX_HANG: "1", FAKE_FX_OUTPUT: completed }, 2_000);
  assert.equal(stopped.status, 124, stopped.stderr);
  assert.deepEqual(await stopped.result(), {
    status: "failed",
    exitCode: 124,
    failure: agentTimeoutFailure(),
  });
  assert.equal(await stopped.read("app/answer.json"), "");
  assert.equal(await exited(Number(await stopped.read("helper.pid"))), true);
});
