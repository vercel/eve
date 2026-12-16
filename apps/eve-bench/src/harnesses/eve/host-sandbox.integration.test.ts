import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { createEveHarness } from "./index.ts";

const exec = promisify(execFile);
const eveDir = process.env.EVE_TEST_EVE_DIR;

// Exercises any plain stock eve app (using HostSandbox + production HTTP Basic auth)
// through eve build, tsc, and runner.mjs.
// EVE_TEST_EVE_DIR=../eve/packages/eve/.package node --test src/harnesses/eve/host-sandbox.integration.test.ts
test(
  "stock eve app with HostSandbox builds, typechecks, authenticates in production mode, and runs tools against task cwd",
  {
    skip: !eveDir && "Set EVE_TEST_EVE_DIR to an installed or built eve package with HostSandbox",
  },
  async (t) => {
    const eve = resolve(eveDir!);
    const version = JSON.parse(await readFile(join(eve, "package.json"), "utf8")).version;
    const app = await mkdtemp(join(tmpdir(), "eve-host-sandbox-"));
    t.after(() => rm(app, { recursive: true, force: true }));
    await mkdir(join(app, "node_modules", ".bin"), { recursive: true });
    await symlink(eve, join(app, "node_modules/eve"));
    await symlink(join(eve, "bin/eve.js"), join(app, "node_modules/.bin/eve"));
    await mkdir(join(app, "agent/channels"), { recursive: true });
    await mkdir(join(app, "agent/instrumentation"), { recursive: true });
    await mkdir(join(app, "agent/tools"), { recursive: true });
    await writeFile(
      join(app, "package.json"),
      JSON.stringify({
        name: "eve-bench-sample-app",
        private: true,
        type: "module",
        dependencies: { eve: version },
      }),
    );
    await writeFile(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ["node"],
        },
        include: ["agent/**/*.ts"],
      }),
    );
    await writeFile(
      join(app, "agent/instructions.md"),
      "Complete the task in the current working directory.\n",
    );
    await writeFile(
      join(app, "agent/tools/web_search.ts"),
      `import { disableTool } from "eve/tools";\nexport default disableTool();\n`,
    );
    await writeFile(
      join(app, "agent/tools/web_fetch.ts"),
      `import { disableTool } from "eve/tools";\nexport default disableTool();\n`,
    );
    await writeFile(
      join(app, "agent/sandbox.ts"),
      `import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";

const unsetHarnessEnv = Object.fromEntries(
  Object.keys(process.env)
    .filter((key) => key.startsWith("EVE_BENCH_") || key.startsWith("EVE_AGENT_"))
    .map((key) => [key, undefined]),
);

export const environment = HostSandbox.environment({ env: unsetHarnessEnv });

export default defineSandbox(() => {
  const cwd = process.env.EVE_BENCH_TASK_WORKDIR;
  if (!cwd) throw new Error("EVE_BENCH_TASK_WORKDIR must be set");
  return environment.open({ cwd });
});
`,
    );
    await writeFile(
      join(app, "agent/channels/eve.ts"),
      `import { verifyHttpBasic, withAuthChallenges } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

const benchAuth = withAuthChallenges(
  (request: Request) => {
    const password = process.env.EVE_BENCH_AUTH_TOKEN;
    if (!password) return null;
    const result = verifyHttpBasic(request.headers.get("authorization"), {
      username: "eve-bench",
      password,
    });
    return result.ok ? result.sessionAuth : null;
  },
  [{ scheme: "Basic", parameters: { realm: "eve-bench", charset: "UTF-8" } }],
);

export default eveChannel({ auth: [benchAuth] });
`,
    );
    await writeFile(
      join(app, "agent/instrumentation/dump.ts"),
      `import { appendFileSync } from "node:fs";
import { defineInstrumentation } from "eve/instrumentation";

const o11yPath = process.env.EVE_BENCH_O11Y_PATH;
function log(event: { readonly type: string }): void {
  if (!o11yPath) return;
  appendFileSync(o11yPath, JSON.stringify({ type: event.type }) + "\\n");
}

export default defineInstrumentation({
  events: {
    "turn.settled": log,
    "session.ended": log,
  },
});
`,
    );
    await writeFile(
      join(app, "agent/agent.ts"),
      `import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

let step = 0;
export default defineAgent({
  model: mockModel(() => {
    if (step++ === 0) {
      return {
        toolCalls: [
          {
            id: "call_1",
            name: "bash",
            input: { command: 'printf "%s|%s|%s" "$(pwd)" "$(cat marker.txt)" "\${EVE_BENCH_AUTH_TOKEN:-stripped}" > probe.out' },
          },
        ],
        usage: { inputTokens: 60, outputTokens: 10 },
      };
    }
    return {
      text: "Alice's report is ready.",
      usage: { inputTokens: 100, outputTokens: 5 },
    };
  }),
});
`,
    );

    const env = {
      ...process.env,
      CI: "true",
      EVE_TELEMETRY_DISABLED: "1",
      EVE_BENCH_MODEL: "openai/gpt-5.4",
    };
    const cli = `import { runCli } from ${JSON.stringify(pathToFileURL(join(eve, "dist/src/cli/run.js")).href)}; await runCli(["build"]);`;
    const built = await exec(process.execPath, ["--input-type=module", "-e", cli], {
      cwd: app,
      env,
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.match(built.stdout, /built output at/u);
    t.diagnostic(`eve build succeeded against ${version} (HostSandbox)`);

    const require = createRequire(import.meta.url);
    const tsPackage = require.resolve("typescript/package.json");
    const tsManifest = JSON.parse(await readFile(tsPackage, "utf8"));
    const tsc = resolve(tsPackage, "..", tsManifest.bin.tsc);
    await symlink(
      resolve(require.resolve("@types/node/package.json"), "../.."),
      join(app, "node_modules/@types"),
    );
    await exec(process.execPath, [tsc, "-p", join(app, "tsconfig.json")], {
      cwd: app,
      env,
      maxBuffer: 8 * 1024 * 1024,
    });

    const taskDir = join(app, "task");
    await mkdir(taskDir, { recursive: true });
    await writeFile(join(taskDir, "marker.txt"), "hello-host-sandbox\n");

    const listener = createServer();
    await new Promise<void>((resolveListen) => listener.listen(0, "127.0.0.1", resolveListen));
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    await new Promise<void>((resolveClose, rejectClose) =>
      listener.close((error) => (error ? rejectClose(error) : resolveClose())),
    );
    await writeFile(join(app, "instruction.md"), "Alice asks for her report.");
    const logs = join(app, "run-logs");
    await exec(process.execPath, [resolve(import.meta.dirname, "./runner.mjs")], {
      cwd: app,
      env: {
        ...env,
        HOME: join(app, "home"),
        EVE_PROJECT_DIR: app,
        EVE_INSTRUCTION_PATH: join(app, "instruction.md"),
        EVE_BENCH_TASK_WORKDIR: taskDir,
        EVE_AGENT_LOGS_DIR: logs,
        EVE_BENCH_O11Y_PATH: join(logs, "observability.ndjson"),
        EVE_AGENT_TIMEOUT_MS: "30000",
        EVE_PORT: String(port),
      },
      maxBuffer: 8 * 1024 * 1024,
    }).catch(async (error: unknown) => {
      throw new Error(
        `${String(error)}\n${await readFile(join(logs, "server.log"), "utf8").catch(() => "No server log")}`,
      );
    });
    const result = JSON.parse(await readFile(join(logs, "result.json"), "utf8"));
    assert.equal(result.failure, null);
    assert.equal(result.message, "Alice's report is ready.");
    assert.equal(result.reachedModel, true);
    assert.equal(result.usage.inputTokens, 160);
    assert.equal(result.usage.outputTokens, 15);
    assert.deepEqual(result.sessionMetrics, [{ toolCallsPerTurn: [1] }]);
    assert.deepEqual(result.overhead, {
      firstStepInputTokens: 60,
      modelSteps: 2,
      toolCalls: { bash: 1 },
    });
    assert.equal(await readFile(join(taskDir, "answer.json"), "utf8"), "Alice's report is ready.");
    const probeOut = await readFile(join(taskDir, "probe.out"), "utf8");
    const [reportedPwd, marker, token] = probeOut.split("|");
    assert.ok(reportedPwd?.endsWith("/task"), `expected task cwd, got ${reportedPwd}`);
    assert.equal(marker, "hello-host-sandbox");
    assert.equal(
      token,
      "stripped",
      "HostSandbox must strip EVE_BENCH_AUTH_TOKEN from bash commands",
    );
    const o11y = (await readFile(join(logs, "observability.ndjson"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(o11y.some((record) => record.type === "turn.settled"));
    assert.ok(
      o11y.some((record) => record.type === "session.ended"),
      "runner ends session cleanly",
    );

    // Verify prepareInstalled builds an isolated sibling copy without failing on self-copy or missing node_modules.
    const cacheDir = await mkdtemp(join(tmpdir(), "eve-installed-cache-"));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));
    await rm(join(app, "instruction.md"));
    await rm(join(app, "run-logs"), { recursive: true, force: true });
    await rm(join(app, "home"), { recursive: true, force: true });
    const bundle = await createEveHarness({
      eve: { kind: "installed" },
      agentDir: app,
      reasoning: "low",
    }).prepare({ cacheDir, model: "openai/gpt-5.4", mcpServers: [], taskDirs: [] });
    assert.ok((await stat(join(bundle.dir, "app/.output/server/index.mjs"))).isFile());
    assert.equal(bundle.settings?.eve, `installed@${version}`);
  },
);
