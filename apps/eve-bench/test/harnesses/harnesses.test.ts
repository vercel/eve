// Runs every CLI harness end to end through the runner against the probe task: real harness
// bundles and CLIs in a real task container, with a scripted fake AI Gateway
// (probe-task/environment/gateway/server.mjs) answering as ai-gateway.vercel.sh, so each harness
// sends its unmodified production configuration. Requires Docker and openssl.
// HARNESSES=codex,pi narrows the run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { app } from "../../src/app.ts";
import { isHarnessName, type HarnessName } from "../../src/core/harness-names.ts";
import type { JobResult, TrialResult } from "../../src/core/result.ts";
import {
  FINAL_ANSWER,
  MCP_RESULT,
  MCP_SERVER,
  MCP_TOOL,
  TURN_USAGE,
} from "./probe-task/environment/gateway/server.mjs";

const run = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const jobsRoot = join(packageRoot, ".generated", "jobs");
const taskDir = join(packageRoot, ".generated", "harness-probe");
/** The probe with its MCP server declared as a task server. */
const mcpTaskDir = join(packageRoot, ".generated", "harness-probe-mcp");
/** The task image's own PATH; a harness may put its tool directory first. */
const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Distinct fake values for every credential the runner forwards, so a leak names its source. */
const CREDENTIALS = {
  AI_GATEWAY_API_KEY: "probe-gateway-key",
  OPENAI_API_KEY: "probe-openai-key",
  ANTHROPIC_API_KEY: "probe-anthropic-key",
  VERCEL_OIDC_TOKEN: "probe-oidc-token",
};

/**
 * `NAME=SOURCE` for each variable in the agent's shell that holds a forwarded credential. The
 * README's "Shells and credentials" table documents why each harness exposes what it does; a
 * change here must update that table too.
 */
const VISIBLE_CREDENTIALS: Record<string, readonly string[]> = {
  codex: [],
  "claude-code": [
    "AI_GATEWAY_API_KEY=AI_GATEWAY_API_KEY",
    "ANTHROPIC_AUTH_TOKEN=AI_GATEWAY_API_KEY",
    "OPENAI_API_KEY=OPENAI_API_KEY",
    "VERCEL_OIDC_TOKEN=VERCEL_OIDC_TOKEN",
  ],
  opencode: [
    "AI_GATEWAY_API_KEY=AI_GATEWAY_API_KEY",
    "ANTHROPIC_API_KEY=AI_GATEWAY_API_KEY",
    "OPENAI_API_KEY=OPENAI_API_KEY",
    "VERCEL_OIDC_TOKEN=VERCEL_OIDC_TOKEN",
  ],
  pi: ["AI_GATEWAY_API_KEY=AI_GATEWAY_API_KEY", "OPENAI_API_KEY=AI_GATEWAY_API_KEY"],
  hermes: [],
  fx: ["AI_GATEWAY_API_KEY=AI_GATEWAY_API_KEY"],
};

const selected: HarnessName[] = (
  process.env.HARNESSES?.split(",").filter(Boolean) ?? Object.keys(VISIBLE_CREDENTIALS)
).map((name) => {
  if (!isHarnessName(name)) throw new Error(`Unknown harness in HARNESSES: ${name}`);
  return name;
});

describe("harnesses run the probe task through a scripted gateway", { concurrency: true }, () => {
  test.before(async () => {
    await rm(taskDir, { recursive: true, force: true });
    await cp(join(packageRoot, "test", "harnesses", "probe-task"), taskDir, { recursive: true });
    await writeCertificates(join(taskDir, "environment", "certs"));
    await rm(mcpTaskDir, { recursive: true, force: true });
    await cp(taskDir, mcpTaskDir, { recursive: true });
    await appendFile(
      join(mcpTaskDir, "task.toml"),
      `\n[[environment.mcp_servers]]\nname = "${MCP_SERVER}"\ntransport = "streamable-http"\nurl = "http://${MCP_SERVER}:8000/mcp"\n`,
    );
    Object.assign(process.env, CREDENTIALS);
  });

  for (const harness of selected) {
    test(harness, { timeout: 15 * 60_000 }, async () => {
      const job = `harness-probe-${harness}`;
      const trial = await runProbe(job, harness);
      const artifacts = join(jobsRoot, job, "harness-probe", "1", "artifacts");

      assert.equal(trial.error, undefined, trial.error ?? "expected no trial error");
      assert.equal(trial.agent.status, "completed", JSON.stringify(trial.agent));
      assert.equal(trial.reward, 1, trial.feedback ?? "expected reward 1");
      assert.equal(trial.reachedModel, true);
      assert.equal((await readFile(join(artifacts, "answer.json"), "utf8")).trim(), FINAL_ANSWER);

      // Two scripted turns, normalized the same way by every adapter.
      const requests = (await readLines(
        join(artifacts, "gateway", "requests.jsonl"),
      )) as GatewayRequest[];
      const turns = requests.map((request) => request.turn).filter(Boolean);
      assert.deepEqual(turns, ["tool", "answer"]);
      // The model sees the whole task instruction exactly once: not doubled, quoted, or rewritten.
      const instruction = JSON.stringify(
        (
          await readFile(
            join(packageRoot, "test", "harnesses", "probe-task", "instruction.md"),
            "utf8",
          )
        ).trim(),
      ).slice(1, -1);
      const first = JSON.stringify(requests.find((request) => request.turn === "tool")!.body);
      assert.equal(
        first.split(instruction).length - 1,
        1,
        "the first model request carries the instruction exactly once",
      );
      assert.deepEqual(
        {
          inputTokens: trial.usage?.inputTokens,
          outputTokens: trial.usage?.outputTokens,
          cachedTokens: trial.usage?.cachedTokens,
        },
        {
          inputTokens: 2 * TURN_USAGE.input,
          outputTokens: 2 * TURN_USAGE.output,
          cachedTokens: 2 * TURN_USAGE.cached,
        },
      );

      // The agent's shell runs in the task's working directory with the task image's environment.
      const env = new Map(
        (await readFile(join(artifacts, "probe-env.txt"), "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      );
      assert.equal(env.get("PWD"), "/app");
      assert.equal(env.get("HOME"), "/root");
      assert.equal(
        env.get("NODE_EXTRA_CA_CERTS"),
        "/usr/local/share/ca-certificates/eve-bench-probe-ca.crt",
      );
      assert.ok(env.get("PATH")?.endsWith(IMAGE_PATH), env.get("PATH") ?? "missing PATH");

      const sources = new Map(Object.entries(CREDENTIALS).map(([name, value]) => [value, name]));
      const visible = [...env]
        .filter(([, value]) => sources.has(value))
        .map(([name, value]) => `${name}=${sources.get(value)}`)
        .sort();
      assert.deepEqual(visible, VISIBLE_CREDENTIALS[harness]);

      // fx sends the job's reasoning level (by default high) as AI Gateway's `reasoning` call option.
      if (harness === "fx") {
        assert.deepEqual(
          requests.filter((request) => request.turn).map((request) => request.body.reasoning),
          ["high", "high"],
        );
      }

      // Harnesses that report overhead see the same two scripted steps: one shell call, then the answer.
      if (harness in OVERHEAD_SHELL_TOOL) {
        assert.deepEqual(trial.overhead, {
          firstStepInputTokens: TURN_USAGE.input,
          modelSteps: 2,
          toolCalls: { [OVERHEAD_SHELL_TOOL[harness]!]: 1 },
        });
      }
      // fx's report counts tool calls only.
      if (harness === "fx") assert.deepEqual(trial.overhead, { toolCalls: { shell: 1 } });
    });
  }

  if (selected.includes("fx")) {
    test("fx finds and calls a task MCP server's tool", { timeout: 15 * 60_000 }, async () => {
      const job = "harness-probe-fx-mcp";
      const trial = await runProbe(job, "fx", undefined, mcpTaskDir);
      const artifacts = join(jobsRoot, job, "harness-probe", "1", "artifacts");
      assert.equal(trial.error, undefined, trial.error ?? "expected no trial error");
      assert.equal(trial.reward, 1, trial.feedback ?? "expected reward 1");
      const requests = (await readLines(
        join(artifacts, "gateway", "requests.jsonl"),
      )) as GatewayRequest[];
      assert.deepEqual(requests.map((request) => request.turn).filter(Boolean), [
        "search",
        "mcp",
        "tool",
        "answer",
      ]);
      // The call reached the task's server as the task declares it, and its result reached the model.
      const calls = (await readLines(join(artifacts, "mcp", "calls.jsonl"))) as {
        host: string;
        message: { method?: string; params?: { name?: string } };
      }[];
      assert.deepEqual(
        calls
          .filter(({ message }) => message.method === "tools/call")
          .map(({ message }) => message.params?.name),
        [MCP_TOOL],
      );
      assert.deepEqual([...new Set(calls.map((call) => call.host))], [`${MCP_SERVER}:8000`]);
      assert.ok(
        JSON.stringify(requests.find((request) => request.turn === "tool")!.body).includes(
          MCP_RESULT,
        ),
      );
      assert.equal(trial.usage?.inputTokens, 4 * TURN_USAGE.input);
      assert.deepEqual(trial.overhead, {
        toolCalls: { toolbox: 1, [`${MCP_SERVER}.${MCP_TOOL}`]: 1, shell: 1 },
      });
    });
  }

  if (selected.includes("pi")) {
    test(
      "pi sends Anthropic models over the Messages API with cache markers and adaptive thinking",
      { timeout: 15 * 60_000 },
      async () => {
        const job = "harness-probe-pi-anthropic";
        const trial = await runProbe(job, "pi", "anthropic/claude-sonnet-5.5");
        assert.equal(trial.error, undefined, trial.error ?? "expected no trial error");
        assert.equal(trial.reward, 1, trial.feedback ?? "expected reward 1");
        const requests = (await readLines(
          join(jobsRoot, job, "harness-probe", "1", "artifacts", "gateway", "requests.jsonl"),
        )) as GatewayRequest[];
        const scripted = requests.filter((request) => request.turn);
        assert.deepEqual(
          scripted.map((request) => [request.path, request.turn]),
          [
            ["/v1/messages", "tool"],
            ["/v1/messages", "answer"],
          ],
        );
        for (const { body } of scripted) {
          // The gateway ID stays intact, as in pi's own AI Gateway catalog.
          assert.equal(body.model, "anthropic/claude-sonnet-5.5");
          assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
          // The harness's reasoning level (here the default, high) reaches Claude as the effort.
          assert.deepEqual(body.output_config, { effort: "high" });
          assert.ok(
            JSON.stringify(body).includes('"cache_control":{"type":"ephemeral"}'),
            "pi marks the prompt for caching",
          );
        }
        assert.deepEqual(
          {
            inputTokens: trial.usage?.inputTokens,
            outputTokens: trial.usage?.outputTokens,
            cachedTokens: trial.usage?.cachedTokens,
          },
          {
            inputTokens: 2 * TURN_USAGE.input,
            outputTokens: 2 * TURN_USAGE.output,
            cachedTokens: 2 * TURN_USAGE.cached,
          },
        );
        assert.deepEqual(trial.overhead, {
          firstStepInputTokens: TURN_USAGE.input,
          modelSteps: 2,
          toolCalls: { bash: 1 },
        });
      },
    );
  }
});

/** The shell tool each overhead-reporting harness advertises to the scripted gateway. */
const OVERHEAD_SHELL_TOOL: Record<string, string> = { pi: "bash", opencode: "shell" };

interface GatewayRequest {
  readonly path: string;
  readonly turn?: string;
  readonly body: {
    readonly model?: string;
    readonly thinking?: unknown;
    readonly output_config?: unknown;
    readonly reasoning?: unknown;
  };
}

async function runProbe(
  job: string,
  harness: HarnessName,
  model = "openai/gpt-5.4",
  probeDir = taskDir,
): Promise<TrialResult> {
  await rm(join(jobsRoot, job), { recursive: true, force: true });
  await app.jobs.start({ harness, model, taskDir: probeDir, job, concurrency: 1 });
  for (;;) {
    const status = await app.jobs.status({ job });
    if (status.state === "failed") assert.fail(status.error ?? `job ${job} failed`);
    if (status.state === "completed") break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  const result = JSON.parse(
    await readFile(join(jobsRoot, job, "result.json"), "utf8"),
  ) as JobResult;
  const [trial] = result.trials;
  assert.ok(trial, `job ${job} recorded no trial`);
  return trial;
}

async function readLines(path: string): Promise<{ turn?: string }[]> {
  return (await readFile(path, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** A throwaway CA the task image trusts, and a certificate for ai-gateway.vercel.sh it signs. */
async function writeCertificates(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const openssl = (...args: string[]) => run("openssl", args, { cwd: dir });
  await openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=eve-bench probe CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    "-keyout",
    "ca-key.pem",
    "-out",
    "ca.pem",
  );
  await openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=ai-gateway.vercel.sh",
    "-keyout",
    "gateway-key.pem",
    "-out",
    "gateway.csr",
  );
  await writeFile(
    join(dir, "gateway.ext"),
    "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n" +
      "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:ai-gateway.vercel.sh\n",
  );
  await openssl(
    "x509",
    "-req",
    "-in",
    "gateway.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca-key.pem",
    "-CAcreateserial",
    "-days",
    "2",
    "-out",
    "gateway.pem",
    "-extfile",
    "gateway.ext",
  );
}
