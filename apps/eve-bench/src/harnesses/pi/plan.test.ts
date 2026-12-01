import assert from "node:assert/strict";
import { test } from "node:test";

import { createCliHarness } from "./index.ts";
import {
  adaptiveThinkingModel,
  anthropicThinkingLevelMap,
  cliEnv,
  cliProtocol,
  executionPlan,
  packageName,
  validateModel,
  validateOptions,
} from "./plan.ts";
import { AGENT_BUDGET_ENV } from "../runtime.ts";

const ctx = {
  model: "deepseek/deepseek-v4",
  installDir: "/installed-agent",
  instructionPath: "/instruction.md",
  taskWorkdir: "/workspace",
  logsDir: "/logs/agent",
  mcpServers: [],
};

test("pi requires a pin and rejects credential-bearing endpoints", () => {
  for (const version of [
    "",
    "latest",
    "next",
    "^1.2.3",
    "1",
    "1.2",
    "*",
    "1.2.3; echo unsafe",
    "v1.2.3",
    "01.2.3",
  ]) {
    assert.throws(
      () => createCliHarness("pi", { version, reasoning: "high" }),
      /explicit exact version/,
    );
  }
  assert.equal(createCliHarness("pi", { version: "1.2.3-rc.1", reasoning: "high" }).name, "pi");
  for (const baseUrl of [
    "https://user:key@example.com/v1",
    "https://example.com/v1?key=secret",
    "https://example.com/#secret",
    "http://example.com",
    "not a URL",
  ]) {
    assert.throws(
      () => createCliHarness("pi", { version: "1.2.3", baseUrl, reasoning: "high" }),
      /without credentials/,
    );
  }
});

test("pi retains full provider-qualified model IDs", () => {
  for (const model of ["deepseek/deepseek-v4", "openai/gpt-5.6", "openai/acme/served-model"]) {
    const plan = executionPlan(
      { version: "1.2.3", reasoning: "high" },
      { ...ctx, model },
      "/runtime",
      "--a 'quote'\n$(touch /never)",
    );
    assert.ok(plan.args.includes(model));
    assert.equal(plan.stdin, "--a 'quote'\n$(touch /never)");
    assert.ok(!plan.args.includes("--"));
    assert.match(plan.configs[0]!.content, /https:\/\/ai-gateway.vercel.sh\/v1/);
    assert.ok(
      !JSON.stringify(
        createCliHarness("pi", { version: "1.2.3", reasoning: "high" }).env({ ...ctx, model }),
      ).includes("API_KEY"),
    );
  }
});

test("pi custom models use runtime environment references and explicit thinking capability", () => {
  const plan = executionPlan({ version: "0.74.0", reasoning: "high" }, ctx, "/runtime", "do it");
  assert.equal(plan.protocol, "chat-completions");
  assert.deepEqual(JSON.parse(plan.configs[0]!.content).providers["eve-bench-gateway"], {
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    apiKey: "$AI_GATEWAY_API_KEY",
    api: "openai-completions",
    models: [{ id: ctx.model, reasoning: true }],
  });
  assert.deepEqual(plan.args.slice(0, 4), ["--print", "--mode", "json", "--session-dir"]);
  assert.ok(plan.args.includes("--thinking"));
});

test("pi sends Anthropic models over AI Gateway's Anthropic Messages API, where it marks prompts for caching", () => {
  const plan = executionPlan(
    { version: "1.7.0", reasoning: "low" },
    { ...ctx, model: "anthropic/claude-sonnet-5.5" },
    "/runtime",
    "do it",
  );
  assert.equal(plan.protocol, "anthropic-messages");
  // The shape of pi's own AI Gateway catalog entries: the SDK appends /v1/messages to the base URL.
  assert.deepEqual(JSON.parse(plan.configs[0]!.content).providers["eve-bench-gateway"], {
    baseUrl: "https://ai-gateway.vercel.sh",
    apiKey: "$AI_GATEWAY_API_KEY",
    api: "anthropic-messages",
    models: [
      {
        id: "anthropic/claude-sonnet-5.5",
        reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh", max: "max", off: null },
        compat: { allowEmptySignature: true, forceAdaptiveThinking: true },
      },
    ],
  });
  assert.ok(plan.args.includes("anthropic/claude-sonnet-5.5"));
  const older = executionPlan(
    { version: "1.7.0" },
    { ...ctx, model: "anthropic/claude-sonnet-4.5" },
    "/runtime",
    "do it",
  );
  assert.deepEqual(JSON.parse(older.configs[0]!.content).providers["eve-bench-gateway"].models, [
    { id: "anthropic/claude-sonnet-4.5", compat: { allowEmptySignature: true } },
  ]);
  // Other models keep Chat Completions, and the recorded protocol follows the model.
  assert.equal(
    executionPlan({ version: "0.85.1" }, { ...ctx, model: "openai/gpt-5.4" }, "/runtime", "do it")
      .protocol,
    "chat-completions",
  );
  assert.equal(cliProtocol("openai/gpt-5.4"), "chat-completions");
});

test("pi gives Claude models the thinking levels pi's AI Gateway catalog gives their family, so xhigh is not clamped", () => {
  // From pi 1.7.0's vercel-ai-gateway catalog: Sonnet 5, Haiku 5.5, and Opus 4.7+ take xhigh, 4.6 only max, and Fable/Opus 5.5+/Sonnet 5.5+ cannot turn thinking off.
  const unclamped = { xhigh: "xhigh", max: "max" };
  const alwaysOn = { ...unclamped, off: null };
  for (const [model, levels] of [
    ["anthropic/claude-sonnet-5.5", alwaysOn],
    ["anthropic/claude-opus-5.5", alwaysOn],
    ["anthropic/claude-fable-5.2", alwaysOn],
    ["anthropic/claude-sonnet-5", unclamped],
    ["anthropic/claude-haiku-5.5", unclamped],
    ["anthropic/claude-opus-4.8-fast", unclamped],
    ["anthropic/claude-sonnet-4.6", { max: "max" }],
    ["anthropic/claude-sonnet-4.5", undefined],
    ["anthropic/claude-haiku-4.5", undefined],
    ["openai/gpt-5.4", undefined],
  ] as const)
    assert.deepEqual(anthropicThinkingLevelMap(model), levels, model);
  const fable = executionPlan(
    { version: "1.7.0", reasoning: "xhigh" },
    { ...ctx, model: "anthropic/claude-fable-5" },
    "/runtime",
    "do it",
  );
  assert.deepEqual(
    JSON.parse(fable.configs[0]!.content).providers["eve-bench-gateway"].models[0].thinkingLevelMap,
    alwaysOn,
  );
});

test("pi uses adaptive thinking for the Claude models pi's AI Gateway catalog marks adaptive", () => {
  for (const model of [
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-opus-5",
    "anthropic/claude-opus-4.8",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-haiku-5.5",
  ]) {
    assert.equal(adaptiveThinkingModel(model), true, model);
  }
  for (const model of [
    "anthropic/claude-sonnet-4.5",
    "anthropic/claude-sonnet-4-20250514",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-5.4",
  ]) {
    assert.equal(adaptiveThinkingModel(model), false, model);
  }
});

test("no reasoning option means no imposed reasoning setting", () => {
  const plan = executionPlan({ version: "1.2.3" }, ctx, "/runtime", "instruction");
  assert.doesNotMatch(plan.configs[0]!.content, /"reasoning"/);
  assert.ok(!plan.args.includes("--thinking"));
  assert.throws(() => validateOptions({ version: "1.2.3", reasoning: "max" }), /reasoning/);
});

test("package names follow Harbor's pi rename boundary", () => {
  assert.equal(packageName("0.73.1"), "@mariozechner/pi-coding-agent");
  assert.equal(packageName("0.74.0-rc.1"), "@mariozechner/pi-coding-agent");
  assert.equal(packageName("0.74.0"), "@earendil-works/pi-coding-agent");
  assert.equal(packageName("1.0.0"), "@earendil-works/pi-coding-agent");
});

test("model validation rejects unqualified IDs and command/control injection", () => {
  for (const model of [
    "gpt-5.6",
    "openai/",
    "openai/gpt\nmodel",
    "openai/$(cmd)",
    "openai/gpt model",
  ]) {
    assert.throws(() => validateModel(model), /full provider-qualified/);
  }
});

test("constructor snapshots options instead of accepting later mutation", () => {
  const options = { version: "1.2.3", reasoning: "high" };
  const harness = createCliHarness("pi", options);
  options.version = "latest";
  assert.match(harness.env(ctx).EVE_BENCH_CLI_OPTIONS!, /1.2.3/);
});

test("pi declares streamable HTTP MCP servers' tools directly through its built-in MCP support", () => {
  const plan = executionPlan(
    { version: "1.7.0" },
    {
      ...ctx,
      mcpServers: [
        { name: "fixture", transport: "streamable-http", url: "http://mcp/stream", args: [] },
        { name: "ignored", transport: "stdio", url: "http://mcp/stdio", args: ["ignored"] },
      ],
    },
    "/runtime",
    "do it",
  );
  // No extension and no MCP opt-out: pi reads the servers from its agent directory.
  assert.ok(!plan.args.includes("--extension"));
  assert.ok(!plan.args.includes("--no-mcp"));
  assert.deepEqual(
    plan.configs.map((config) => config.path),
    ["/runtime/pi/models.json", "/runtime/pi/mcp.json"],
  );
  assert.deepEqual(JSON.parse(plan.configs[1]!.content), {
    mcpServers: {
      fixture: { type: "streamable-http", url: "http://mcp/stream", exposure: "direct" },
    },
  });
});

test("pi writes only to its runtime agent directory, never the task's HOME", () => {
  const plan = executionPlan({ version: "1.7.0" }, ctx, "/runtime", "do it");
  assert.ok(plan.configs.every((config) => config.path.startsWith("/runtime/pi/")));
  assert.deepEqual(JSON.parse(plan.configs[1]!.content), { mcpServers: {} });
  assert.deepEqual(plan.env, { PI_CODING_AGENT_DIR: "/runtime/pi" });
});

test("CLI env keeps the container's own variables, HOME, and PATH, minus credentials", () => {
  const container = {
    PATH: "/opt/task/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: "/root",
    LANG: "en_US.UTF-8",
    TASK_IMAGE_SETTING: "kept",
    XDG_CONFIG_HOME: "/root/.config",
    AI_GATEWAY_API_KEY: "fake-gateway",
    OPENAI_API_KEY: "fake-openai",
    ANTHROPIC_API_KEY: "fake-anthropic",
    VERCEL_OIDC_TOKEN: "fake-oidc",
    EVE_BENCH_CLI_CONTEXT: "{}",
    UNSET: undefined,
  };
  const plan = executionPlan({ version: "0.85.1" }, ctx, "/runtime", "do it");
  assert.deepEqual(cliEnv(container, plan.env), {
    PATH: "/opt/task/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: "/root",
    LANG: "en_US.UTF-8",
    TASK_IMAGE_SETTING: "kept",
    XDG_CONFIG_HOME: "/root/.config",
    PI_CODING_AGENT_DIR: "/runtime/pi",
  });
});

test("pi runs its bundled runner under the bundled Node, with the agent budget", () => {
  const harness = createCliHarness("pi", { version: "1.2.3", reasoning: "high" });
  assert.equal(
    harness.command({ ...ctx, installDir: "/has space/and'quote" }),
    `exec '/has space/and'"'"'quote/arch/node' '/has space/and'"'"'quote/pi/runner.ts'`,
  );
  assert.equal(harness.env(ctx)[AGENT_BUDGET_ENV], undefined);
  assert.equal(harness.env({ ...ctx, agentTimeoutMs: 60_000 })[AGENT_BUDGET_ENV], "54000");
});
