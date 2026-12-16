import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  claudeCodeSettings,
  createClaudeCodeHarness,
  deriveClaudeCodeResult,
  findClaudeCodeAnswer,
  mapClaudeCodeModel,
  RESULT_WRITER,
  RUN_SH,
} from "./claude-code.ts";
import { NODE_VERSION } from "./node-runtime.ts";
import { agentTimeoutFailure, SUPERVISE_MJS } from "./agent-deadline.ts";
import { exited } from "./test-processes.ts";

const ndjson = (...events: object[]) =>
  events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const init = {
  type: "system",
  subtype: "init",
  model: "anthropic/claude-sonnet-4-6",
  tools: ["Bash"],
};
const assistant = (model = "anthropic/claude-sonnet-4-6", id = "msg_1", usage?: object) => {
  const message: {
    id: string;
    role: "assistant";
    model: string;
    content: { type: "text"; text: string }[];
    usage?: object;
  } = { id, role: "assistant", model, content: [{ type: "text", text: "Working on it" }] };
  if (usage) message.usage = usage;
  return { type: "assistant", message };
};
const tokens = (input: number, cacheCreation: number, cacheRead: number, output: number) => ({
  input_tokens: input,
  cache_creation_input_tokens: cacheCreation,
  cache_read_input_tokens: cacheRead,
  output_tokens: output,
});
// Two responses, the first split across three events (text, then two tool uses) that repeat its usage
// as it grows, as Claude Code streams them; only the last usage of each message id counts.
const splitResponses = [
  assistant(undefined, "msg_1", tokens(10, 100, 0, 1)),
  assistant(undefined, "msg_1", tokens(10, 100, 0, 5)),
  { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
  assistant(undefined, "msg_1", tokens(10, 100, 0, 7)),
  assistant(undefined, "msg_2", tokens(4, 20, 100, 3)),
];

test("records no reasoning level, which the adapter does not pass to Claude Code", () => {
  assert.deepEqual(claudeCodeSettings("2.1.267"), {
    version: "2.1.267",
    nodeVersion: NODE_VERSION,
    usageSemantics: 2,
  });
});

test("passes AI Gateway model ids through unchanged", () => {
  assert.equal(mapClaudeCodeModel("openai/gpt-5.4"), "openai/gpt-5.4");
  assert.equal(mapClaudeCodeModel("anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
  assert.throws(() => mapClaudeCodeModel("  "), /must not be empty/);
});

test("derives completed usage from Claude Code JSON output", () => {
  const fixture = {
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 0.0475,
    usage: {
      input_tokens: 125,
      cache_creation_input_tokens: 300,
      cache_read_input_tokens: 1_200,
      output_tokens: 84,
    },
  };

  assert.deepEqual(deriveClaudeCodeResult(ndjson(init, assistant(), fixture), 0), {
    status: "completed",
    exitCode: 0,
    usage: {
      inputTokens: 1_625,
      outputTokens: 84,
      cachedTokens: 1_200,
      costUsd: 0.0475,
    },
    reachedModel: true,
  });
});

test("keeps Claude Code token usage when the output reports no cost", () => {
  const fixture = {
    type: "result",
    is_error: false,
    usage: {
      input_tokens: 125,
      cache_creation_input_tokens: 300,
      cache_read_input_tokens: 1_200,
      output_tokens: 84,
    },
  };

  assert.deepEqual(deriveClaudeCodeResult(JSON.stringify(fixture), 0).usage, {
    inputTokens: 1_625,
    outputTokens: 84,
    cachedTokens: 1_200,
  });
});

test("marks CLI and structured errors failed without inventing usage", () => {
  assert.deepEqual(deriveClaudeCodeResult("", 1), {
    status: "failed",
    exitCode: 1,
  });
  assert.deepEqual(deriveClaudeCodeResult(JSON.stringify({ type: "result", is_error: true }), 0), {
    status: "failed",
    exitCode: 0,
  });
});

test("shows a model response from assistant messages, turns, or tokens, and not from failed requests", () => {
  // Stopped before its result event: the streamed assistant message is the only evidence.
  assert.deepEqual(deriveClaudeCodeResult(ndjson(init, assistant()), 124), {
    status: "failed",
    exitCode: 124,
    reachedModel: true,
  });
  assert.equal(
    deriveClaudeCodeResult(ndjson({ type: "result", is_error: false, num_turns: 2 }), 0)
      .reachedModel,
    true,
  );
  // An API error surfaces as a synthetic assistant message and an error result with one turn and no tokens.
  const unauthorized = ndjson(init, assistant("<synthetic>"), {
    type: "result",
    subtype: "success",
    is_error: true,
    num_turns: 1,
    result: "API Error: 401",
    usage: {
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
  });
  assert.deepEqual(deriveClaudeCodeResult(unauthorized, 1), {
    status: "failed",
    exitCode: 1,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  });
  assert.equal(deriveClaudeCodeResult(ndjson(init), 1).reachedModel, undefined);
});

test("a run stopped before its result event sums each response's last usage from the assistant events, without cost", () => {
  // Same semantics as the result event: input counts cache creation and reads, cachedTokens counts reads.
  assert.deepEqual(deriveClaudeCodeResult(ndjson(init, ...splitResponses), 124), {
    status: "failed",
    exitCode: 124,
    usage: { inputTokens: 110 + 124, outputTokens: 7 + 3, cachedTokens: 100 },
    reachedModel: true,
  });
  // A response that omits its cache counts still counts its input and output.
  assert.deepEqual(
    deriveClaudeCodeResult(
      ndjson(assistant(undefined, "msg_1", { input_tokens: 8, output_tokens: 2 })),
      124,
    ).usage,
    { inputTokens: 8, outputTokens: 2, cachedTokens: 0 },
  );
  // Assistant events without usage leave the usage unknown.
  assert.equal(deriveClaudeCodeResult(ndjson(init, assistant()), 124).usage, undefined);
});

test("a result event's usage and cost take precedence over the assistant events", () => {
  const result = {
    type: "result",
    is_error: false,
    total_cost_usd: 0.25,
    usage: tokens(1, 2, 3, 4),
  };
  assert.deepEqual(deriveClaudeCodeResult(ndjson(init, ...splitResponses, result), 0), {
    status: "completed",
    exitCode: 0,
    usage: { inputTokens: 6, outputTokens: 4, cachedTokens: 3, costUsd: 0.25 },
    reachedModel: true,
  });
});

test("the shipped result writer is generated from the tested functions", () => {
  for (const fn of [deriveClaudeCodeResult, findClaudeCodeAnswer])
    assert.ok(RESULT_WRITER.includes(fn.toString()));
  assert.match(RESULT_WRITER, /^function assistantUsage\(/m);
  // Claude Code's -p mode accepts stream-json output only together with --verbose.
  assert.match(RUN_SH, / -p --dangerously-skip-permissions --output-format stream-json --verbose /);
});

test(
  "generated Claude Code bundle writes its result and stops the CLI before the agent timeout, using a local fake CLI",
  { timeout: 20_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "claude-code-generated-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    t.mock.method(globalThis, "fetch", () => {
      throw new Error("Network forbidden in generated-runner test");
    });
    const cacheDir = join(root, "cache");
    for (const arch of ["x64", "arm64"]) {
      const dir = join(cacheDir, `node-v${NODE_VERSION}`, arch);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "node"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
        { mode: 0o755 },
      );
    }
    const bin = join(root, "bin");
    await mkdir(bin);
    // Installs a fake claude executable where each npm package would put it.
    await writeFile(
      join(bin, "npm"),
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
const dir = prefix + "/node_modules/" + args.at(-1).replace(/@[^@]+$/, "");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(dir + "/claude", ${JSON.stringify(`#!${process.execPath}
const fs = require("node:fs");
if (process.env.CLAUDE_TEST_HELPER_PID) {
  process.stdout.write(process.env.CLAUDE_TEST_PARTIAL);
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.CLAUDE_TEST_HELPER_PID, String(helper.pid));
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(process.env.CLAUDE_TEST_OUTPUT);
}
`)}, { mode: 0o755 });
`,
      { mode: 0o755 },
    );
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    const harness = createClaudeCodeHarness();
    const bundle = await (async () => {
      try {
        return await harness.prepare({
          cacheDir,
          model: "anthropic/claude-sonnet-4-6",
          mcpServers: [],
          taskDirs: [],
        });
      } finally {
        process.env.PATH = oldPath;
      }
    })();
    await cp(bundle.arch!.x64, join(bundle.dir, "arch"), { recursive: true });
    const logsDir = join(root, "logs");
    await mkdir(logsDir);
    const instructionPath = join(root, "instruction.md");
    await writeFile(instructionPath, "Solve the fixture");
    const ctx = {
      model: "anthropic/claude-sonnet-4-6",
      installDir: bundle.dir,
      instructionPath,
      logsDir,
      taskWorkdir: root,
      mcpServers: [],
      agentTimeoutMs: 4_000,
    };
    const run = (env: Record<string, string>) => {
      const child = spawnSync("/bin/sh", [join(bundle.dir, "run.sh")], {
        encoding: "utf8",
        timeout: 15_000,
        env: {
          PATH: "/usr/bin:/bin",
          ...harness.env(ctx),
          AI_GATEWAY_API_KEY: "fake-test-key",
          ...env,
        },
      });
      return { status: child.status, stderr: child.stderr };
    };
    const output = ndjson(init, assistant(), {
      type: "result",
      is_error: false,
      total_cost_usd: 0.5,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 1,
        cache_read_input_tokens: 3,
        output_tokens: 2,
      },
    });
    const completed = run({ CLAUDE_TEST_OUTPUT: output });
    assert.equal(completed.status, 0, completed.stderr);
    assert.deepEqual(
      JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")),
      deriveClaudeCodeResult(output, 0),
    );
    assert.equal(await readFile(join(logsDir, "transcript.ndjson"), "utf8"), output);

    // A stopped run has no result event, so it records the timeout with the usage its streamed
    // assistant events carry, and no cost.
    // The agent also left a directory where the answer goes; that must not change the result or exit status.
    await rm(join(root, "answer.json"));
    await mkdir(join(root, "answer.json"));
    const helperPidPath = join(root, "helper.pid");
    const stopped = run({
      CLAUDE_TEST_HELPER_PID: helperPidPath,
      CLAUDE_TEST_PARTIAL: ndjson(init, ...splitResponses),
    });
    assert.equal(stopped.status, 124, stopped.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")), {
      status: "failed",
      exitCode: 124,
      usage: { inputTokens: 234, outputTokens: 10, cachedTokens: 100 },
      reachedModel: true,
      failure: agentTimeoutFailure(),
    });
    assert.match(stopped.stderr, /\[eve-bench\] could not write answer\.json/);
    assert.equal(await exited(Number(await readFile(helperPidPath, "utf8"))), true);
  },
);

test("takes the final answer from the result event's result text", () => {
  assert.equal(
    findClaudeCodeAnswer(
      ndjson(init, assistant(), { type: "result", subtype: "success", result: '{"n":1}' }),
    ),
    '{"n":1}',
  );
  assert.equal(
    findClaudeCodeAnswer(ndjson({ type: "result", subtype: "error_max_turns", is_error: true })),
    undefined,
  );
  assert.equal(findClaudeCodeAnswer(ndjson({ type: "assistant", result: "not final" })), undefined);
  assert.equal(findClaudeCodeAnswer(""), undefined);
});

test("shipped run.sh writes result.json and the final answer to the task workdir", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-claude-code-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installDir = join(root, "installed-agent");
  await mkdir(join(installDir, "arch"), { recursive: true });
  await writeFile(join(installDir, "run.sh"), RUN_SH, { mode: 0o755 });
  await writeFile(join(installDir, "write-result.mjs"), RESULT_WRITER);
  await writeFile(join(installDir, "supervise.mjs"), SUPERVISE_MJS);
  await symlink(process.execPath, join(installDir, "arch", "node"));
  // Stands in for the Claude Code CLI: prints the fixture output and exits with the fixture code.
  await writeFile(
    join(installDir, "arch", "claude"),
    `#!/bin/sh\nprintf '%s' "$FAKE_CLAUDE_OUTPUT"\nexit "$FAKE_CLAUDE_EXIT"\n`,
    { mode: 0o755 },
  );
  const instructionPath = join(root, "instruction.md");
  await writeFile(instructionPath, "Return JSON.");
  const success = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: '{"answer": 42}\n',
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      output_tokens: 4,
    },
  };
  const cases = [
    { output: ndjson(init, assistant(), success), exitCode: 0, answer: '{"answer": 42}\n' },
    {
      output: ndjson(init, { type: "result", subtype: "error_max_turns", is_error: true }),
      exitCode: 1,
      answer: "",
    },
    { output: "not json", exitCode: 2, answer: "" },
  ];
  const harness = createClaudeCodeHarness();
  for (const [index, { output, exitCode, answer }] of cases.entries()) {
    const logsDir = join(root, `logs-${index}`);
    const taskWorkdir = join(root, `app-${index}`);
    await mkdir(logsDir);
    await mkdir(taskWorkdir);
    const ctx = {
      model: "anthropic/claude-sonnet-4-6",
      installDir,
      instructionPath,
      logsDir,
      taskWorkdir,
      mcpServers: [],
    };
    const child = spawnSync("/bin/sh", [join(installDir, "run.sh")], {
      cwd: taskWorkdir,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        ...harness.env(ctx),
        AI_GATEWAY_API_KEY: "fake-test-key",
        FAKE_CLAUDE_OUTPUT: output,
        FAKE_CLAUDE_EXIT: String(exitCode),
      },
    });
    assert.equal(child.status, exitCode, child.stderr);
    assert.deepEqual(
      JSON.parse(await readFile(join(logsDir, "result.json"), "utf8")),
      deriveClaudeCodeResult(output, exitCode),
    );
    assert.equal(await readFile(join(taskWorkdir, "answer.json"), "utf8"), answer);
    assert.equal(answer, findClaudeCodeAnswer(output) ?? "");
  }
});
