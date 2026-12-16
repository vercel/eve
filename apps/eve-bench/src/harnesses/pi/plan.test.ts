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
  type SupportedCliName,
} from "./plan.ts";
import {
  addStep,
  assistantStep,
  finalAssistantText,
  modelResponded,
  SecretRedactor,
  type CliOverhead,
} from "./output.ts";
import { AGENT_BUDGET_ENV } from "../agent-deadline.ts";

const ctx = {
  model: "deepseek/deepseek-v4",
  installDir: "/installed-agent",
  instructionPath: "/instruction.md",
  taskWorkdir: "/workspace",
  logsDir: "/logs/agent",
  mcpServers: [],
};

for (const name of ["pi", "opencode", "codex"] as const) {
  test(`${name} requires a pin and rejects credential-bearing endpoints`, () => {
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
        () => createCliHarness(name, { version, reasoning: "high" }),
        /explicit exact version/,
      );
    }
    assert.equal(createCliHarness(name, { version: "1.2.3-rc.1", reasoning: "high" }).name, name);
    for (const baseUrl of [
      "https://user:key@example.com/v1",
      "https://example.com/v1?key=secret",
      "https://example.com/#secret",
      "http://example.com",
      "not a URL",
    ]) {
      assert.throws(
        () => createCliHarness(name, { version: "1.2.3", baseUrl, reasoning: "high" }),
        /without credentials/,
      );
    }
  });

  test(`${name} retains full provider-qualified model IDs`, () => {
    for (const model of ["deepseek/deepseek-v4", "openai/gpt-5.6", "openai/acme/served-model"]) {
      const plan = executionPlan(
        name,
        { version: "1.2.3", reasoning: "high" },
        { ...ctx, model },
        "/runtime",
        "--a 'quote'\n$(touch /never)",
      );
      assert.ok(
        plan.args.includes(model) || plan.args.includes(`--model=eve-bench-gateway/${model}`),
      );
      if (name === "pi") {
        assert.equal(plan.stdin, "--a 'quote'\n$(touch /never)");
        assert.ok(!plan.args.includes("--"));
      } else {
        assert.equal(plan.args.at(-1), "--a 'quote'\n$(touch /never)");
        assert.equal(plan.args.at(-2), "--");
      }
      assert.match(plan.configs[0]!.content, /https:\/\/ai-gateway.vercel.sh\/v1/);
      assert.ok(
        !JSON.stringify(
          createCliHarness(name, { version: "1.2.3", reasoning: "high" }).env({ ...ctx, model }),
        ).includes("API_KEY"),
      );
    }
  });
}

test("pi custom models use runtime environment references and explicit thinking capability", () => {
  const plan = executionPlan(
    "pi",
    { version: "0.74.0", reasoning: "high" },
    ctx,
    "/runtime",
    "do it",
  );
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
    "pi",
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
    "pi",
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
    executionPlan(
      "pi",
      { version: "0.85.1" },
      { ...ctx, model: "openai/gpt-5.4" },
      "/runtime",
      "do it",
    ).protocol,
    "chat-completions",
  );
  assert.equal(cliProtocol("pi", "openai/gpt-5.4"), "chat-completions");
  assert.equal(cliProtocol("codex", "anthropic/claude-sonnet-5.5"), "responses");
});

test("pi gives Claude models the thinking levels pi's AI Gateway catalog gives their family, so xhigh is not clamped", () => {
  // From pi 1.7.0's vercel-ai-gateway catalog: Sonnet 5, Haiku 5.5, and Opus 4.7+ take xhigh, 4.6 only max, and Fable/Opus 5.5+/Sonnet 5.5+ cannot turn thinking off.
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-sonnet-5.5"), {
    xhigh: "xhigh",
    max: "max",
    off: null,
  });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-opus-5.5"), {
    xhigh: "xhigh",
    max: "max",
    off: null,
  });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-sonnet-5"), {
    xhigh: "xhigh",
    max: "max",
  });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-haiku-5.5"), {
    xhigh: "xhigh",
    max: "max",
  });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-opus-4.8-fast"), {
    xhigh: "xhigh",
    max: "max",
  });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-sonnet-4.6"), { max: "max" });
  assert.deepEqual(anthropicThinkingLevelMap("anthropic/claude-fable-5.2"), {
    xhigh: "xhigh",
    max: "max",
    off: null,
  });
  for (const model of [
    "anthropic/claude-sonnet-4.5",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-5.4",
  ])
    assert.equal(anthropicThinkingLevelMap(model), undefined, model);
  const fable = executionPlan(
    "pi",
    { version: "1.7.0", reasoning: "xhigh" },
    { ...ctx, model: "anthropic/claude-fable-5" },
    "/runtime",
    "do it",
  );
  assert.deepEqual(
    JSON.parse(fable.configs[0]!.content).providers["eve-bench-gateway"].models[0].thinkingLevelMap,
    { xhigh: "xhigh", max: "max", off: null },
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

test("pi overhead counts model steps, the first step's input, and the tools each step called", () => {
  // Trimmed from swe-lean cancel-async-tasks attempt 1 (pi 0.85.1, anthropic/claude-sonnet-5.5).
  const end = (message: object) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", ...message } });
  const lines = [
    JSON.stringify({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "Create run.py" }] },
    }),
    end({
      content: [
        {
          type: "toolCall",
          id: "toolu_01EdphvSRYCZsgYN8DgFDBLb",
          name: "write",
          arguments: { path: "/app/run.py" },
        },
      ],
      usage: { input: 2591, output: 514, cacheRead: 0, cacheWrite: 0 },
      stopReason: "toolUse",
    }),
    JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "write" }],
        usage: { input: 2591 },
      },
    }),
    end({
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "Done." },
      ],
      usage: { input: 3124, output: 383, cacheRead: 0, cacheWrite: 0 },
      stopReason: "stop",
    }),
    end({ content: [], stopReason: "error", errorMessage: "529", usage: { input: 0, output: 0 } }),
  ];
  let overhead: CliOverhead = { modelSteps: 0, toolCalls: {} };
  for (const line of lines) {
    const step = assistantStep(line);
    if (step) overhead = addStep(overhead, step);
  }
  assert.deepEqual(overhead, {
    firstStepInputTokens: 2591,
    modelSteps: 2,
    toolCalls: { write: 1 },
  });
  // Cache reads and writes are part of the prompt, as in usage.
  assert.equal(
    assistantStep(
      end({
        content: [{ type: "text", text: "hi" }],
        usage: { input: 3, cacheRead: 2000, cacheWrite: 100 },
      }),
    )?.inputTokens,
    2103,
  );
  // A missing or non-numeric count leaves the step's input unknown instead of a partial sum or 0.
  for (const usage of [
    { output: 5 },
    { input: 3, cacheRead: 2000 },
    { input: "3", cacheRead: 0, cacheWrite: 0 },
  ]) {
    assert.deepEqual(assistantStep(end({ content: [{ type: "text", text: "hi" }], usage })), {
      tools: [],
    });
  }
  // A first step without usage leaves the prompt size unknown; later steps do not stand in for it.
  const unpriced = addStep(addStep({ modelSteps: 0, toolCalls: {} }, { tools: ["bash"] }), {
    inputTokens: 900,
    tools: ["bash"],
  });
  assert.deepEqual(unpriced, { modelSteps: 2, toolCalls: { bash: 2 } });
});

test("OpenCode uses a custom compatible provider, not OpenAI's Responses loader", () => {
  const plan = executionPlan(
    "opencode",
    { version: "1.2.3", reasoning: "high" },
    ctx,
    "/runtime",
    "do it",
  );
  const provider = JSON.parse(plan.configs[0]!.content).provider["eve-bench-gateway"];
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(provider.env, ["OPENAI_API_KEY"]);
  assert.equal(provider.options.baseURL, "https://ai-gateway.vercel.sh/v1");
  assert.deepEqual(provider.models[ctx.model].variants, { high: { reasoningEffort: "high" } });
  assert.ok(plan.args.includes("--dangerously-skip-permissions"));
  assert.ok(plan.args.includes("--variant"));
});

test("Codex has env-key auth, a Responses wire API, and no auth.json", () => {
  const plan = executionPlan(
    "codex",
    { version: "0.118.0", reasoning: "high" },
    ctx,
    "/runtime",
    "do it",
  );
  assert.equal(plan.protocol, "responses");
  assert.match(plan.configs[0]!.content, /env_key = "AI_GATEWAY_API_KEY"/);
  assert.match(plan.configs[0]!.content, /requires_openai_auth = false/);
  assert.match(plan.configs[0]!.content, /wire_api = "responses"/);
  assert.doesNotMatch(plan.configs[0]!.content, /auth.json/);
  assert.ok(plan.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(plan.args.includes("model_reasoning_effort=high"));
});

test("no reasoning option means no imposed reasoning setting", () => {
  for (const name of ["pi", "opencode", "codex"] as const) {
    const plan = executionPlan(name, { version: "1.2.3" }, ctx, "/runtime", "instruction");
    assert.doesNotMatch(
      plan.configs[0]!.content,
      /reasoningEffort|model_reasoning_effort|"reasoning"/,
    );
    assert.ok(!plan.args.includes("--variant"));
  }
  assert.throws(() => validateOptions("pi", { version: "1.2.3", reasoning: "max" }), /reasoning/);
  assert.throws(
    () => validateOptions("codex", { version: "1.2.3", reasoning: "off" }),
    /reasoning/,
  );
});

test("package names follow Harbor's pi rename boundary", () => {
  assert.equal(packageName("pi", "0.73.1"), "@mariozechner/pi-coding-agent");
  assert.equal(packageName("pi", "0.74.0-rc.1"), "@mariozechner/pi-coding-agent");
  assert.equal(packageName("pi", "0.74.0"), "@earendil-works/pi-coding-agent");
  assert.equal(packageName("pi", "1.0.0"), "@earendil-works/pi-coding-agent");
  assert.equal(packageName("codex", "0.118.0"), "@openai/codex");
  assert.equal(packageName("opencode", "1.2.3"), "opencode-ai");
});

test("Hermes fails explicitly before installation, without a substitute agent", () => {
  assert.throws(
    () => createCliHarness("hermes", { version: "v2026.7.20", reasoning: "high" }),
    /Hermes is not supported.*pinned, audited Python\/uv bundle/,
  );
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

test("redaction covers every byte boundary including escaped and Unicode secrets", () => {
  for (const secret of ["fake-key-abcdef", 'fake-"key', "fake-秘密"]) {
    for (const form of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]) {
      const input = Buffer.from(`prefix ${form} suffix ${form}!`);
      for (let split = 0; split <= input.length; split++) {
        const redactor = new SecretRedactor(secret);
        const output =
          redactor.push(input.subarray(0, split)) +
          redactor.push(input.subarray(split)) +
          redactor.finish();
        assert.equal(output, "prefix [REDACTED] suffix [REDACTED]!");
      }
    }
  }
});

test("pi declares streamable HTTP MCP servers' tools directly through its built-in MCP support", () => {
  const plan = executionPlan(
    "pi",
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
  const plan = executionPlan("pi", { version: "1.7.0" }, ctx, "/runtime", "do it");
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
  const plan = executionPlan("pi", { version: "0.85.1" }, ctx, "/runtime", "do it");
  assert.deepEqual(cliEnv(container, plan.env), {
    PATH: "/opt/task/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: "/root",
    LANG: "en_US.UTF-8",
    TASK_IMAGE_SETTING: "kept",
    XDG_CONFIG_HOME: "/root/.config",
    PI_CODING_AGENT_DIR: "/runtime/pi",
  });
});

test("OpenCode reads its config from the harness-owned XDG config home", () => {
  const plan = executionPlan("opencode", { version: "1.2.3" }, ctx, "/runtime", "do it");
  assert.equal(plan.configs[0]!.path, `${plan.env.XDG_CONFIG_HOME}/opencode/opencode.json`);
  assert.ok(plan.env.XDG_CACHE_HOME!.startsWith("/runtime/"));
});

test("pi retains final assistant text verbatim from JSON output", () => {
  assert.equal(
    finalAssistantText(
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}\n' +
        '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"final\\nanswer"}]}}\n',
    ),
    "final\nanswer",
  );
});

// Keep the supported surface explicit in the pure tests, independently of parent wiring.
const supported: SupportedCliName[] = ["pi", "opencode", "codex"];
test("all supported adapters implement the shared Harness contract", () => {
  for (const name of supported) {
    const harness = createCliHarness(name, { version: "1.2.3", reasoning: "high" });
    assert.equal(typeof harness.prepare, "function");
    assert.match(
      harness.command({ ...ctx, installDir: "/has space/and'quote" }),
      /^exec '.*\/pi\/runner\.ts'$/,
    );
    assert.equal(harness.env(ctx)[AGENT_BUDGET_ENV], undefined);
    assert.equal(harness.env({ ...ctx, agentTimeoutMs: 60_000 })[AGENT_BUDGET_ENV], "54000");
  }
});

test("pi counts an assistant message as a model response only when it has tokens or content without an error", () => {
  const end = (message: object) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", ...message } });
  assert.equal(
    modelResponded(end({ content: [{ type: "text", text: "hi" }], stopReason: "stop" })),
    true,
  );
  assert.equal(
    modelResponded(end({ content: [], usage: { input: 5, output: 1 }, stopReason: "error" })),
    true,
  );
  assert.equal(
    modelResponded(
      end({
        content: [],
        stopReason: "error",
        errorMessage: "401",
        usage: { input: 0, output: 0 },
      }),
    ),
    false,
  );
  assert.equal(
    modelResponded(end({ content: [{ type: "text", text: "" }], stopReason: "aborted" })),
    false,
  );
  assert.equal(
    modelResponded(
      JSON.stringify({
        type: "message_start",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      }),
    ),
    false,
  );
  assert.equal(
    modelResponded(
      JSON.stringify({
        type: "message_end",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
    ),
    false,
  );
  assert.equal(modelResponded("not json"), false);
});
