import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestAgentInfoResult } from "#internal/testing/agent-info-fixture.js";
import {
  useTemporaryAppRoots,
  useTemporaryDirectories,
} from "#internal/testing/use-temporary-app-roots.js";

const PAYLOAD_SIZE = 2_000_000;
const createAppRoot = useTemporaryAppRoots();
const createScratchDirectory = useTemporaryDirectories();

it("writes the complete JSON report to piped stdout", async () => {
  const appRoot = await createScratchDirectory("eve-eval-json-report-");
  await createEvalApp(appRoot);

  const server = createEvalTargetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address() as AddressInfo;
    const result = await runEvalCli(appRoot, [
      "eval",
      "--json",
      "--url",
      `http://127.0.0.1:${address.port}`,
    ]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");

    const report = JSON.parse(result.stdout) as {
      results: [{ result: { logs: [string] } }];
    };
    expect(report.results[0].result.logs[0]).toHaveLength(PAYLOAD_SIZE);
  } finally {
    await closeServer(server);
  }
});

it.each([
  { name: "the pipe consumer closes early", mode: "close-early" as const },
  { name: "its descriptor is closed", mode: "closed" as const },
])("still exits when stdout $name", async ({ mode }) => {
  const appRoot = await createScratchDirectory("eve-eval-json-closed-pipe-");
  await createEvalApp(appRoot);

  const server = createEvalTargetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const address = server.address() as AddressInfo;
    const result = await runEvalCli(
      appRoot,
      ["eval", "--json", "--url", `http://127.0.0.1:${address.port}`],
      mode,
    );

    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    await closeServer(server);
  }
});

it("keeps local eval --strict --json stdout valid JSON when tools log or use sandboxes", async () => {
  const { appRoot } = await createAppRoot("eve-eval-json-sandbox-", {
    files: {
      "package.json": `${JSON.stringify({ dependencies: { eve: "*" }, name: "eval-json-sandbox-test", private: true, type: "module" })}\n`,
      "agent/instructions.md": "You are a helpful assistant.\n",
      "agent/sandbox/sandbox.ts": [
        'import { defineSandbox } from "eve/sandbox";',
        'import { JustBashSandbox } from "eve/sandbox/just-bash";',
        "export const environment = JustBashSandbox.environment();",
        "export default defineSandbox(() => environment.open());",
        "",
      ].join("\n"),
      "agent/agent.ts": [
        'import { defineAgent } from "eve";',
        'import { mockModel } from "eve/evals";',
        'console.log("agent-module-loaded");',
        "export default defineAgent({",
        "  model: mockModel({",
        "    respond: ({ toolResults }) =>",
        "      toolResults.length === 0",
        '        ? { toolCalls: [{ name: "bash", input: { command: "printf sandbox-ok" } }] }',
        '        : "ok",',
        "  }),",
        "});",
        "",
      ].join("\n"),
      "evals/evals.config.ts": [
        'import { defineEvalConfig } from "eve/evals";',
        "export default defineEvalConfig({});",
        "",
      ].join("\n"),
      "evals/smoke.eval.ts": [
        'import { defineEval } from "eve/evals";',
        "export default defineEval({",
        "  async test(t) {",
        '    await t.send("Hello");',
        "    t.succeeded();",
        '    t.calledTool("bash", { count: 1, output: /sandbox-ok/ });',
        "  },",
        "});",
        "",
      ].join("\n"),
    },
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await runEvalCli(appRoot, ["eval", "--strict", "--json"], "collect", 30_000);

    expect(result.exitCode, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      failed: number;
      passed: number;
      results: [{ id: string; verdict: string }];
    };
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.results[0]).toMatchObject({ id: "smoke", verdict: "passed" });
    expect(result.stderr).toContain("agent-module-loaded");
    expect(result.stderr).toContain("eve: initializing 1 sandbox template...");
    expect(result.stderr).toContain("eve: starting sandbox command: printf sandbox-ok");
  }
}, 60_000);

async function createEvalApp(appRoot: string): Promise<void> {
  await mkdir(join(appRoot, "agent"), { recursive: true });
  await mkdir(join(appRoot, "evals"), { recursive: true });
  await writeFile(
    join(appRoot, "package.json"),
    `${JSON.stringify({ name: "eval-json-report-test", private: true, type: "module" })}\n`,
  );
  await writeFile(
    join(appRoot, "agent", "agent.js"),
    'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
  );
  await writeFile(
    join(appRoot, "evals", "large-report.eval.ts"),
    [
      "export default {",
      '  _tag: "EveEval",',
      "  async test(t) {",
      `    t.log("A".repeat(${PAYLOAD_SIZE}));`,
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(appRoot, "evals", "evals.config.ts"),
    'export default { _tag: "EveEvalConfig" };\n',
  );
}

function createEvalTargetServer(): Server {
  const info = createTestAgentInfoResult({ name: "eval-json-report-test" });
  return createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/eve/v1/health") {
      response.end(JSON.stringify({ ok: true, status: "ready", workflowId: "test-workflow" }));
      return;
    }
    if (request.url === "/eve/v1/info") {
      response.end(JSON.stringify(info));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });
}

async function runEvalCli(
  appRoot: string,
  args: readonly string[],
  stdoutMode: "collect" | "close-early" | "closed" = "collect",
  timeoutMs = 10_000,
): Promise<{ exitCode: number | null; stderr: string; stdout: string }> {
  const cliEntrypointUrl = new URL("../../../dist/src/cli/run.js", import.meta.url).href;
  const runnerDir = await createScratchDirectory("eve-eval-json-runner-");
  const runnerPath = join(runnerDir, "run.mjs");
  const closeStdout =
    stdoutMode === "closed" ? 'import { closeSync } from "node:fs";\ncloseSync(1);\n' : "";
  await writeFile(
    runnerPath,
    `${closeStdout}const { runCli } = await import(${JSON.stringify(cliEntrypointUrl)});\nawait runCli(${JSON.stringify(args)});\n`,
  );
  const child = spawn(process.execPath, [runnerPath], {
    cwd: appRoot,
    env: {
      ...process.env,
      EVE_EVAL_AUTH_TOKEN: "test-token",
      EVE_TELEMETRY_DISABLED: "1",
      NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  if (stdoutMode === "close-early") {
    child.stdout.destroy();
  } else {
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  }
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("eve eval did not exit after stdout closed"));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
  return {
    exitCode,
    stderr: Buffer.concat(stderr).toString("utf8"),
    stdout: Buffer.concat(stdout).toString("utf8"),
  };
}

async function closeServer(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}
