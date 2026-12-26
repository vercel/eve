import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hashInputs } from "../bundle.ts";
import { agentTimeoutFailure } from "../agent-deadline.ts";
import { NODE_VERSION } from "../node-runtime.ts";
import { exited } from "../test-processes.ts";

import {
  compiledOpenCodeHasVercelModel,
  createOpenCodeHarness,
  deriveOpenCodeResult,
  fetchOpenCodeVercelModelEntry,
  findFinalOpenCodeAssistantText,
  findOpenCodeSessionId,
  mapOpenCodeModel,
  renderOpenCodeConfig,
} from "./index.ts";

test("mapOpenCodeModel sends Anthropic models through the anthropic provider and others through vercel", () => {
  assert.equal(mapOpenCodeModel("openai/gpt-5.4"), "vercel/openai/gpt-5.4");
  assert.equal(mapOpenCodeModel("google/gemini-3.8-flash"), "vercel/google/gemini-3.8-flash");
  assert.equal(mapOpenCodeModel("openai/acme/served-model"), "vercel/openai/acme/served-model");
  // The anthropic provider takes Anthropic's own model IDs, which use dashes where gateway IDs use dots.
  assert.equal(mapOpenCodeModel("anthropic/claude-sonnet-5.5"), "anthropic/claude-sonnet-5-5");
  assert.equal(mapOpenCodeModel("anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
  assert.throws(() => mapOpenCodeModel("gpt-5.4"), /provider\/model/u);
  // The run appends the reasoning variant after #, so a model ID must not carry one.
  assert.throws(() => mapOpenCodeModel("openai/gpt-5.4#high"), /provider\/model/u);
});

test("OpenCode renders streamable HTTP MCP servers into a per-run config", () => {
  const mcpServers = [
    { name: "d0-fixture", transport: "streamable-http", url: "http://d0:3000/mcp", args: [] },
  ] as const;
  // The config points the anthropic provider at AI Gateway and turns off web search, whose first
  // use asks a question no trial can answer.
  const gateway = { anthropic: { options: { baseURL: "https://ai-gateway.vercel.sh/v1" } } };
  assert.deepEqual(JSON.parse(renderOpenCodeConfig(mcpServers)), {
    websearch: false,
    provider: gateway,
    mcp: { "d0-fixture": { type: "remote", url: "http://d0:3000/mcp" } },
  });
  assert.deepEqual(JSON.parse(renderOpenCodeConfig([])), { websearch: false, provider: gateway });
  const helium = { id: "google/gemini-helium", name: "Gemini Helium", reasoning: true };
  assert.deepEqual(JSON.parse(renderOpenCodeConfig([], { "google/gemini-helium": helium })), {
    websearch: false,
    provider: { ...gateway, vercel: { models: { "google/gemini-helium": helium } } },
  });
  assert.equal(
    createOpenCodeHarness({ reasoning: "high" }).env({
      model: "openai/gpt-5.4",
      installDir: "/installed-agent",
      instructionPath: "/installed-agent/instruction.md",
      taskWorkdir: "/app",
      logsDir: "/logs/agent",
      mcpServers,
    }).OPENCODE_MCP_SERVERS,
    JSON.stringify(mcpServers),
  );
});

test("OpenCode rejects unsupported or invalid MCP server configuration", () => {
  const server = { name: "d0", transport: "sse", url: "http://d0/mcp", args: [] };
  // opencode skips a malformed MCP entry with only a log warning, so the config must be rejected here.
  assert.throws(() => renderOpenCodeConfig([server]), /streamable-http/u);
  assert.throws(
    () => renderOpenCodeConfig([{ ...server, transport: "streamable-http", name: "not valid" }]),
    /server name/u,
  );
  assert.throws(
    () =>
      renderOpenCodeConfig([{ ...server, transport: "streamable-http", url: "file:///tmp/mcp" }]),
    /HTTP\(S\)/u,
  );
});

test("findFinalOpenCodeAssistantText preserves the final assistant text verbatim", () => {
  const answer = "First answer\n\nFinal answer without a newline";
  const fixture = [
    JSON.stringify({ type: "text", part: { type: "text", text: "draft" } }),
    "not-json",
    JSON.stringify({ type: "text", part: { type: "text", text: answer } }),
  ].join("\n");
  assert.equal(findFinalOpenCodeAssistantText(fixture), answer);
  assert.equal(findFinalOpenCodeAssistantText(""), undefined);
});

test("deriveOpenCodeResult totals step usage including cache reads", () => {
  const fixture = [
    JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
    JSON.stringify({
      type: "step_finish",
      part: {
        type: "step-finish",
        cost: 0.012,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40, write: 10 } },
      },
    }),
    JSON.stringify({
      type: "step_finish",
      part: {
        type: "step-finish",
        cost: 0.003,
        tokens: { input: 25, output: 7, cache: { read: 0 } },
      },
    }),
  ].join("\n");

  // OpenCode reports uncached input, cache read/write, output, and reasoning separately.
  assert.deepEqual(deriveOpenCodeResult(fixture, 0), {
    status: "completed",
    exitCode: 0,
    usage: { inputTokens: 175, outputTokens: 32, cachedTokens: 40, costUsd: 0.015 },
    reachedModel: true,
  });
});

// One assistant step carrying the session's tokens, unless the test supplies its own messages.
const sessionExport = (
  tokens: object,
  cost?: number,
  messages: readonly object[] = [{ type: "assistant", tokens, content: [] }],
) => {
  const info: { id: string; outcome: string; tokens: object; cost?: number } = {
    id: "ses_1",
    outcome: "succeeded",
    tokens,
  };
  if (cost !== undefined) info.cost = cost;
  return JSON.stringify({ info, messages });
};

test("deriveOpenCodeResult takes usage from the session export, which includes the final step the stream omits", () => {
  // The stream reported one tool step; the export also counts the final text-only step.
  const events = [
    JSON.stringify({
      type: "step_finish",
      part: {
        type: "step-finish",
        cost: 0.01,
        tokens: { input: 100, output: 20, cache: { read: 0 } },
      },
    }),
    JSON.stringify({ type: "text", part: { type: "text", text: "done" } }),
  ].join("\n");
  const session = sessionExport(
    { input: 150, output: 25, reasoning: 300, cache: { read: 40, write: 10 } },
    0.02,
  );
  assert.deepEqual(deriveOpenCodeResult(events, 0, session), {
    status: "completed",
    exitCode: 0,
    usage: { inputTokens: 200, outputTokens: 325, cachedTokens: 40, costUsd: 0.02 },
    reachedModel: true,
    overhead: { firstStepInputTokens: 200, modelSteps: 1, toolCalls: {} },
  });
  // Without an export, or with one that is not a session, the streamed steps are the usage.
  for (const missing of [undefined, "", "not-json", JSON.stringify({ info: {} })]) {
    assert.deepEqual(deriveOpenCodeResult(events, 0, missing).usage, {
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 0,
      costUsd: 0.01,
    });
  }
  // An unpriced model's zero cost stays no measurement.
  assert.deepEqual(
    deriveOpenCodeResult(events, 0, sessionExport({ input: 5, output: 1 }, 0)).usage,
    { inputTokens: 5, outputTokens: 1, cachedTokens: 0 },
  );
});

test("deriveOpenCodeResult reads overhead only from the session export, whose assistant messages are the steps", () => {
  // Trimmed from swe-lean growth-driver-diagnosis attempt 1 (opencode 2.0.20, anthropic/claude-sonnet-5.5).
  const execute = (inner: string[]) => ({
    type: "tool",
    id: "toolu_execute",
    name: "execute",
    state: {
      status: "completed",
      input: { code: 'return search({query:"fixture"})' },
      metadata: {
        toolCalls: inner.map((tool) => ({ tool, status: "completed", input: {} })),
        truncated: false,
      },
    },
  });
  const step = (input: number, read: number, write: number, tools: object[]) => ({
    type: "assistant",
    agent: "build",
    finish: tools.length ? "tool-calls" : "stop",
    tokens: { input, output: 60, reasoning: 0, cache: { read, write } },
    content: tools,
  });
  const messages = [
    { type: "user", text: "Which routing providers drove the increase?" },
    step(4, 10477, 0, [execute(["search"])]),
    { type: "system", text: "The Code Mode tool catalog has changed." },
    step(2, 14103, 0, [
      execute(["d0-fixture.fixture_lookup_metrics", "d0-fixture.fixture_resolve_semantic_sql"]),
    ]),
    step(2, 14103, 1208, [
      execute(["d0-fixture.fixture_execute_sql", "d0-fixture.fixture_execute_sql"]),
    ]),
    // An execute that ran no tool still did work: it counts once.
    step(2, 15311, 1423, [
      execute([]),
      { type: "tool", id: "toolu_shell", name: "shell", state: { status: "completed" } },
    ]),
    // A message without tokens is no completed step, so its calls are not counted either.
    {
      type: "assistant",
      agent: "build",
      content: [{ type: "tool", id: "toolu_lost", name: "shell" }],
    },
    step(2, 18770, 373, []),
    { type: "idle", outcome: "succeeded" },
  ];
  const session = sessionExport(
    { input: 14, output: 1329, reasoning: 0, cache: { read: 89498, write: 5040 } },
    0.044,
    messages,
  );
  assert.deepEqual(deriveOpenCodeResult("", 0, session).overhead, {
    firstStepInputTokens: 10481,
    modelSteps: 5,
    toolCalls: {
      search: 1,
      "d0-fixture.fixture_lookup_metrics": 1,
      "d0-fixture.fixture_resolve_semantic_sql": 1,
      "d0-fixture.fixture_execute_sql": 2,
      execute: 1,
      shell: 1,
    },
  });
  // The stream omits the final step, so without an export the overhead is unavailable, not a count of streamed steps.
  const streamed = JSON.stringify({
    type: "step_finish",
    part: { type: "step-finish", tokens: { input: 100, output: 20 } },
  });
  assert.equal(deriveOpenCodeResult(streamed, 0).overhead, undefined);
});

test("findOpenCodeSessionId reads the run's session from the first event that names one", () => {
  const events = [
    "diagnostic line",
    JSON.stringify({ type: "step_start", sessionID: "ses_f0bf62713ffeUxPK40gJkqhvw6" }),
    JSON.stringify({ type: "text", sessionID: "ses_other" }),
  ].join("\n");
  assert.equal(findOpenCodeSessionId(events), "ses_f0bf62713ffeUxPK40gJkqhvw6");
  assert.equal(
    findOpenCodeSessionId(JSON.stringify({ type: "step_start", sessionID: "ses_1 --flag" })),
    undefined,
  );
  assert.equal(findOpenCodeSessionId(""), undefined);
});

test("deriveOpenCodeResult records no cost when any step lacks one", () => {
  const step = (part: object) =>
    JSON.stringify({ type: "step_finish", part: { type: "step-finish", ...part } });
  const fixture = [
    step({ cost: 0.012, tokens: { input: 100, output: 20, cache: { read: 40 } } }),
    step({ tokens: { input: 25, output: 7, cache: { read: 0 } } }),
  ].join("\n");
  assert.deepEqual(deriveOpenCodeResult(fixture, 0).usage, {
    inputTokens: 165,
    outputTokens: 27,
    cachedTokens: 40,
  });
});

test("deriveOpenCodeResult shows a model response from streamed output before any usage", () => {
  const text = JSON.stringify({
    type: "text",
    part: { type: "text", text: "Looking at the repository" },
  });
  assert.deepEqual(
    deriveOpenCodeResult(
      `${JSON.stringify({ type: "step_start", part: { type: "step-start" } })}\n${text}\n`,
      124,
    ),
    {
      status: "failed",
      exitCode: 124,
      reachedModel: true,
    },
  );
  assert.equal(
    deriveOpenCodeResult(JSON.stringify({ type: "step_start", part: { type: "step-start" } }), 124)
      .reachedModel,
    undefined,
  );
});

test("deriveOpenCodeResult omits the zero cost OpenCode reports for unpriced models", () => {
  const fixture = JSON.stringify({
    type: "step_finish",
    part: {
      type: "step-finish",
      cost: 0,
      tokens: { input: 5_000, output: 21, reasoning: 713, cache: { read: 900, write: 0 } },
    },
  });
  assert.deepEqual(deriveOpenCodeResult(fixture, 0), {
    status: "completed",
    exitCode: 0,
    usage: { inputTokens: 5_900, outputTokens: 734, cachedTokens: 900 },
    reachedModel: true,
  });
});

test("deriveOpenCodeResult marks error events failed and omits absent usage", () => {
  const fixture = `${JSON.stringify({
    type: "error",
    error: { name: "ProviderAuthError", data: { message: "Unauthorized" } },
  })}\nnot-json\n`;

  assert.deepEqual(deriveOpenCodeResult(fixture, 0), {
    status: "failed",
    exitCode: 0,
    failure: { type: "ProviderAuthError", message: "Unauthorized" },
  });
  assert.deepEqual(deriveOpenCodeResult("", 1), { status: "failed", exitCode: 1 });
});

const openCodeFailureCases = [
  {
    event: {
      type: "error",
      error: {
        name: "APIError",
        data: {
          message: "Model unavailable",
          responseHeaders: { authorization: "omit-header" },
          responseBody: "omit-body",
        },
      },
    },
    failure: { type: "APIError", message: "Model unavailable" },
  },
  {
    event: { type: "error", error: { type: "ProviderAuthError", message: "Unauthorized" } },
    failure: { type: "ProviderAuthError", message: "Unauthorized" },
  },
  {
    event: { type: "error", message: "Request failed" },
    failure: { type: "error", message: "Request failed" },
  },
];

test("OpenCode selects structured error fields only and ignores malformed diagnostics", () => {
  for (const { event, failure } of openCodeFailureCases) {
    assert.deepEqual(deriveOpenCodeResult(`raw transcript\n${JSON.stringify(event)}\nnull\n`, 1), {
      status: "failed",
      exitCode: 1,
      failure,
    });
  }
  for (const error of [null, [], { data: { message: {} } }, { message: " " }]) {
    assert.deepEqual(deriveOpenCodeResult(JSON.stringify({ type: "error", error }), 0), {
      status: "failed",
      exitCode: 0,
    });
  }
});

test("generated OpenCode bundle runs the pinned CLI through AI Gateway and writes structured results with a local fake CLI", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-generated-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Network forbidden in generated-runner test");
  });
  const cacheDir = join(root, "cache");
  for (const arch of ["x64", "arm64"]) {
    const nodeDir = join(cacheDir, `node-v${NODE_VERSION}`, arch);
    const cliDir = join(cacheDir, "opencode-v2.4.2", arch);
    await mkdir(nodeDir, { recursive: true });
    await mkdir(cliDir, { recursive: true });
    await writeFile(
      join(nodeDir, "node"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      { mode: 0o755 },
    );
    await writeFile(
      join(cliDir, "opencode"),
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "session") {
  fs.writeFileSync(process.env.OPENCODE_TEST_EXPORT_ARGS, JSON.stringify({ args, dataHome: process.env.XDG_DATA_HOME }));
  if (!fs.existsSync(process.env.OPENCODE_TEST_SESSION)) process.exit(1);
  process.stdout.write(fs.readFileSync(process.env.OPENCODE_TEST_SESSION));
  process.exit(0);
}
fs.writeFileSync(process.env.OPENCODE_TEST_ARGS, JSON.stringify({
  args, stdin: fs.readFileSync(0, "utf8"), apiKey: process.env.AI_GATEWAY_API_KEY, anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  disableModelsFetch: process.env.OPENCODE_DISABLE_MODELS_FETCH,
  disableAutoupdate: process.env.OPENCODE_DISABLE_AUTOUPDATE,
  configHome: process.env.XDG_CONFIG_HOME, dataHome: process.env.XDG_DATA_HOME,
}));
process.stdout.write(fs.readFileSync(process.env.OPENCODE_TEST_EVENTS));
process.exitCode = Number(process.env.OPENCODE_TEST_EXIT);
if (process.env.OPENCODE_TEST_HELPER_PID) {
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.OPENCODE_TEST_HELPER_PID, String(helper.pid));
  setInterval(() => {}, 1000);
}
`,
      { mode: 0o755 },
    );
  }
  const mcpServers = [
    { name: "task-api", transport: "streamable-http", url: "http://task-api:8080/mcp", args: [] },
  ];
  const instructionPath = join(root, "instruction.md");
  const instruction = "--a 'quote'\n$(never-execute-this)";
  await writeFile(instructionPath, instruction);
  const logsDir = join(root, "logs");
  const taskWorkdir = join(root, "task");
  await mkdir(logsDir);
  await mkdir(taskWorkdir);
  const eventsPath = join(root, "fixture.ndjson");
  const sessionPath = join(root, "session.json");
  const sessionId = "ses_f0bf62713ffeUxPK40gJkqhvw6";
  const usageEvent = {
    type: "step_finish",
    sessionID: sessionId,
    part: { cost: 0.01, tokens: { input: 10, output: 2, cache: { read: 3 } } },
  };
  const streamedUsage = { inputTokens: 13, outputTokens: 2, cachedTokens: 3, costUsd: 0.01 };
  const session = sessionExport(
    { input: 20, output: 5, reasoning: 7, cache: { read: 3, write: 1 } },
    0.03,
  );
  const sessionUsage = { inputTokens: 24, outputTokens: 12, cachedTokens: 3, costUsd: 0.03 };
  const sessionOverhead = { firstStepInputTokens: 24, modelSteps: 1, toolCalls: {} };
  const text = JSON.stringify({
    type: "text",
    sessionID: sessionId,
    part: { type: "text", text: "final\nanswer" },
  });
  const cases = [
    ...openCodeFailureCases.map(({ event, failure }) => ({
      events: `raw transcript\n${JSON.stringify(event)}\n`,
      exitCode: 0,
      session: undefined,
      expected: { status: "failed", exitCode: 0, failure },
      answer: "",
    })),
    {
      events: "not-json\n",
      exitCode: 7,
      session: undefined,
      expected: { status: "failed", exitCode: 7 },
      answer: "",
    },
    {
      events: `${JSON.stringify(usageEvent)}\n${text}`,
      exitCode: 0,
      session,
      expected: {
        status: "completed",
        exitCode: 0,
        usage: sessionUsage,
        reachedModel: true,
        overhead: sessionOverhead,
      },
      answer: "final\nanswer",
    },
    {
      // The export failed, so the streamed usage stands.
      events: `${JSON.stringify(usageEvent)}\n${text}`,
      exitCode: 0,
      session: undefined,
      expected: { status: "completed", exitCode: 0, usage: streamedUsage, reachedModel: true },
      answer: "final\nanswer",
    },
    {
      events: `${JSON.stringify(usageEvent)}\n${JSON.stringify(openCodeFailureCases[0]!.event)}`,
      exitCode: 1,
      session,
      expected: {
        status: "failed",
        exitCode: 1,
        usage: sessionUsage,
        reachedModel: true,
        overhead: sessionOverhead,
        failure: openCodeFailureCases[0]!.failure,
      },
      answer: "",
    },
  ];
  const keys = new Set<unknown>();
  for (const reasoning of ["medium", "high", "low"] as const) {
    const harness = createOpenCodeHarness({ reasoning });
    const bundle = await harness.prepare({
      cacheDir,
      model: "google/gemini-3.8-flash",
      mcpServers: [],
      taskDirs: [],
    });
    keys.add(bundle.provenance?.key);
    assert.equal(bundle.provenance?.opencodeVersion, "2.4.2");
    assert.deepEqual(bundle.settings, {
      version: "2.4.2",
      reasoning,
      nodeVersion: NODE_VERSION,
      usageSemantics: 2,
      instruction: "stdin",
    });
    assert.equal(bundle.provenance?.nodeVersion, NODE_VERSION);
    assert.match(
      String(bundle.provenance?.provider),
      /anthropic on AI Gateway's Anthropic Messages API/u,
    );
    assert.deepEqual(bundle.provenance?.releaseSha256, {
      x64: "99d288cb5c68411622cbd5a5629afb8f07110cd0a748d7cdd7eb34b08cf56f5a",
      arm64: "d0847f587adca7339c69e22631c50edd6e4f97dee99cec8596e1ec810b98ae95",
    });
    const runSh = await readFile(join(bundle.dir, "run.sh"), "utf8");
    const configWriter = await readFile(join(bundle.dir, "config-writer.mjs"), "utf8");
    const resultWriter = await readFile(join(bundle.dir, "result.mjs"), "utf8");
    const supervisor = await readFile(join(bundle.dir, "supervise.mjs"), "utf8");
    const releases = Object.fromEntries(
      Object.entries(bundle.provenance!.releaseSha256 as Record<string, string>).map(
        ([arch, sha256]) => [arch, { sha256 }],
      ),
    );
    const keyFor = async (config: string, result: string) =>
      (
        await hashInputs(
          "opencode:2.4.2",
          `reasoning:${reasoning}`,
          `node:${NODE_VERSION}`,
          JSON.stringify(releases),
          runSh,
          config,
          result,
          supervisor,
        )
      ).slice(0, 16);
    assert.equal(bundle.provenance?.key, await keyFor(configWriter, resultWriter));
    assert.notEqual(
      bundle.provenance?.key,
      await keyFor(configWriter.replace("streamable-http", "changed"), resultWriter),
    );
    assert.notEqual(
      bundle.provenance?.key,
      await keyFor(
        configWriter,
        resultWriter.replace("failure = { type, message }", "failure = undefined"),
      ),
    );
    assert.equal(
      (await harness.prepare({ cacheDir, model: "openai/gpt-5.4", mcpServers: [], taskDirs: [] }))
        .dir,
      bundle.dir,
    );
    await cp(bundle.arch!.x64, join(bundle.dir, "arch"), { recursive: true });
    const env = (ctx: Parameters<typeof harness.env>[0], extra: Record<string, string> = {}) => ({
      PATH: "/usr/bin:/bin",
      ...harness.env(ctx),
      AI_GATEWAY_API_KEY: "fake-test-key",
      OPENCODE_TEST_ARGS: join(root, "args.json"),
      OPENCODE_TEST_EXPORT_ARGS: join(root, "export-args.json"),
      OPENCODE_TEST_EVENTS: eventsPath,
      OPENCODE_TEST_SESSION: sessionPath,
      ...extra,
    });
    for (const model of [
      "google/gemini-3.8-flash",
      "openai/gpt-5.4",
      "anthropic/claude-sonnet-4-6",
      "openai/acme/served-model",
    ]) {
      const ctx = {
        model,
        installDir: bundle.dir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers,
      };
      for (const { events, exitCode, session: exported, expected, answer } of cases) {
        await writeFile(eventsPath, events);
        await rm(sessionPath, { force: true });
        if (exported) await writeFile(sessionPath, exported);
        const child = spawnSync("/bin/sh", [join(bundle.dir, "run.sh")], {
          cwd: taskWorkdir,
          encoding: "utf8",
          env: env(ctx, { OPENCODE_TEST_EXIT: String(exitCode) }),
        });
        assert.equal(child.status, exitCode, child.stderr);
        const result = JSON.parse(await readFile(join(logsDir, "result.json"), "utf8"));
        assert.deepEqual(result, expected);
        assert.deepEqual(result, deriveOpenCodeResult(events, exitCode, exported));
        assert.equal(await readFile(join(taskWorkdir, "answer.json"), "utf8"), answer);
      }
      const config = JSON.parse(await readFile(join(logsDir, "opencode.json"), "utf8"));
      assert.deepEqual(config, {
        websearch: false,
        provider: { anthropic: { options: { baseURL: "https://ai-gateway.vercel.sh/v1" } } },
        mcp: { "task-api": { type: "remote", url: "http://task-api:8080/mcp" } },
      });
      assert.ok(!JSON.stringify(config).includes("fake-test-key"));
      const invocation = JSON.parse(await readFile(join(root, "args.json"), "utf8"));
      assert.equal(invocation.apiKey, "fake-test-key");
      assert.equal(invocation.anthropicApiKey, "fake-test-key");
      // Every opencode home is the trial's own, and the catalog fetch and self-update are off.
      assert.equal(invocation.configHome, join(logsDir, "xdg-config"));
      assert.equal(invocation.dataHome, join(logsDir, "xdg-data"));
      assert.equal(invocation.disableModelsFetch, "1");
      assert.equal(invocation.disableAutoupdate, "1");
      // The instruction arrives once and verbatim on stdin; run would quote an argument message and send it twice after --.
      assert.deepEqual(invocation.args, [
        "run",
        "--standalone",
        "--format",
        "json",
        "--auto",
        "--thinking",
        "-m",
        `${model.startsWith("anthropic/") ? model : `vercel/${model}`}#${reasoning}`,
      ]);
      assert.equal(invocation.stdin, instruction);
      // The export reads the run's session from the same private server and data directory.
      assert.deepEqual(JSON.parse(await readFile(join(root, "export-args.json"), "utf8")), {
        args: ["session", "export", "--standalone", sessionId],
        dataHome: join(logsDir, "xdg-data"),
      });
    }
    if (reasoning === "medium") {
      // At the deadline opencode and what it started are killed; result.json keeps the usage streamed so far.
      const ctx = {
        model: "openai/gpt-5.4",
        installDir: bundle.dir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers,
        agentTimeoutMs: 4_000,
      };
      await writeFile(eventsPath, `${JSON.stringify(usageEvent)}\n`);
      await rm(sessionPath, { force: true });
      // The agent also left a directory where the answer goes; that must not change the result or exit status.
      await rm(join(taskWorkdir, "answer.json"));
      await mkdir(join(taskWorkdir, "answer.json"));
      const helperPidPath = join(root, "helper.pid");
      const child = spawnSync("/bin/sh", [join(bundle.dir, "run.sh")], {
        cwd: taskWorkdir,
        encoding: "utf8",
        timeout: 15_000,
        env: env(ctx, { OPENCODE_TEST_EXIT: "0", OPENCODE_TEST_HELPER_PID: helperPidPath }),
      });
      assert.equal(child.status, 124, child.stderr);
      assert.deepEqual(JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")), {
        status: "failed",
        exitCode: 124,
        usage: streamedUsage,
        reachedModel: true,
        failure: agentTimeoutFailure(),
      });
      assert.match(child.stderr, /\[eve-bench\] could not write answer\.json/);
      assert.equal(await exited(Number(await readFile(helperPidPath, "utf8"))), true);
      await rm(join(taskWorkdir, "answer.json"), { recursive: true });
      await rm(join(logsDir, "agent-timeout.json"), { force: true });
    }
    const invalid = spawnSync(
      process.execPath,
      [join(bundle.dir, "config-writer.mjs"), join(root, "invalid.json")],
      {
        encoding: "utf8",
        env: {
          OPENCODE_MODEL: "google/gemini-3.8-flash",
          OPENCODE_MCP_SERVERS: JSON.stringify([{ ...mcpServers[0], transport: "stdio" }]),
        },
      },
    );
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /only supports streamable-http/);
    const unknownLevel = spawnSync(
      process.execPath,
      [join(bundle.dir, "config-writer.mjs"), join(root, "unknown-level.json")],
      {
        encoding: "utf8",
        env: { OPENCODE_MODEL: "google/gemini-3.8-flash", OPENCODE_REASONING: "xhigh" },
      },
    );
    assert.equal(unknownLevel.status, 1);
    assert.match(unknownLevel.stderr, /Unsupported OpenCode reasoning value/);
    const supplementalDir = join(root, `supplemental-${reasoning}`);
    await mkdir(supplementalDir);
    await cp(join(bundle.dir, "config-writer.mjs"), join(supplementalDir, "config-writer.mjs"));
    const heliumEntry = { id: "google/gemini-helium", name: "Gemini Helium", reasoning: true };
    await writeFile(
      join(supplementalDir, "vercel-models.json"),
      JSON.stringify({ "google/gemini-helium": heliumEntry }),
    );
    const supplementalOut = join(supplementalDir, "opencode.json");
    const supplementalRun = spawnSync(
      process.execPath,
      [join(supplementalDir, "config-writer.mjs"), supplementalOut],
      { encoding: "utf8", env: { OPENCODE_REASONING: reasoning } },
    );
    assert.equal(supplementalRun.status, 0, supplementalRun.stderr);
    assert.deepEqual(JSON.parse(await readFile(supplementalOut, "utf8")).provider.vercel, {
      models: { "google/gemini-helium": heliumEntry },
    });
  }
  assert.equal(keys.size, 3);
});

test("fetchOpenCodeVercelModelEntry prefers models.dev, falls back to AI Gateway, and fails when absent", async () => {
  const modelsDevEntry = {
    id: "google/gemini-helium",
    name: "Gemini Helium",
    limit: { context: 1_048_576, output: 65_536 },
  };
  const fromModelsDev = await fetchOpenCodeVercelModelEntry("google/gemini-helium", async (url) =>
    String(url).includes("models.dev")
      ? Response.json({ vercel: { models: { "google/gemini-helium": modelsDevEntry } } })
      : new Response("unexpected", { status: 500 }),
  );
  assert.deepEqual(fromModelsDev, modelsDevEntry);

  const fromGateway = await fetchOpenCodeVercelModelEntry("google/gemini-helium", async (url) =>
    String(url).includes("models.dev")
      ? new Response("down", { status: 503 })
      : Response.json({
          data: [
            {
              id: "google/gemini-helium",
              name: "Gemini Helium",
              context_window: 1_048_576,
              max_tokens: 1_048_576,
              tags: ["reasoning", "vision", "structured-output"],
              reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
              pricing: { input: "0.0000015", output: "0.0000075", input_cache_read: "0.000000075" },
            },
          ],
        }),
  );
  assert.deepEqual(fromGateway, {
    id: "google/gemini-helium",
    name: "Gemini Helium",
    attachment: true,
    reasoning: true,
    tool_call: true,
    structured_output: true,
    limit: { context: 1_048_576, output: 65_536 },
    canonical_model_id: "google/gemini-helium",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
    cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
  });

  await assert.rejects(
    fetchOpenCodeVercelModelEntry("google/does-not-exist", async () =>
      Response.json({ data: [], vercel: { models: {} } }),
    ),
    /not found in models\.dev or AI Gateway/,
  );
});

test("compiledOpenCodeHasVercelModel checks only the vercel provider catalog block", () => {
  const payload = Buffer.from(
    `\0prefix{"google":{"models":{"google/gemini-3.1-pro":{"id":"google/gemini-3.1-pro"}}},"vercel":{"models":{"google/gemini-3.1-pro-preview":{"id":"google/gemini-3.1-pro-preview","name":"brace } in string \\"quoted\\""},"openai/gpt-6.2-sol":{"id":"openai/gpt-6.2-sol"}}}}suffix\0`,
    "utf8",
  );
  assert.equal(compiledOpenCodeHasVercelModel(payload, "google/gemini-3.1-pro-preview"), true);
  assert.equal(compiledOpenCodeHasVercelModel(payload, "openai/gpt-6.2-sol"), true);
  assert.equal(compiledOpenCodeHasVercelModel(payload, "google/gemini-3.1-pro"), false);
  assert.equal(compiledOpenCodeHasVercelModel(payload, "google/gemini-helium"), false);
});
