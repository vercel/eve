import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV } from "#internal/application/build-output-environment.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#protocol/routes.js";
import { useScenarioApp } from "#testing/scenario-app.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const runFile = promisify(execFile);
const scenarioApp = useScenarioApp();
const scratchDirectory = useTemporaryDirectories();

describe("packed host build", () => {
  it("builds with eve's own Rolldown and leaves the app's dependencies alone", async () => {
    const app = await scenarioApp({
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "You are a precise assistant.\n",
      },
      installDependencies: true,
      name: "packed-host-build",
      packageManager: "npm",
    });
    const manifestFiles = ["package.json", "package-lock.json"];
    const manifestsBefore = await Promise.all(
      manifestFiles.map(async (file) => await readFile(join(app.appRoot, file))),
    );
    const { CI: _ci, ...env } = process.env;

    const { stderr, stdout } = await runFile(
      process.execPath,
      [
        join(app.appRoot, "node_modules", "eve", "bin", "eve.js"),
        "build",
        "--skip-sandbox-prewarm",
      ],
      { cwd: app.appRoot, env, maxBuffer: 20 * 1024 * 1024 },
    );

    const output = `${stdout}\n${stderr}`;
    expect(output).not.toMatch(/install(?:ing)? automatically|is not installed|deprecat/i);
    for (const [index, file] of manifestFiles.entries()) {
      expect(await readFile(join(app.appRoot, file)), file).toEqual(manifestsBefore[index]);
    }

    const manifest = async (path: string) =>
      JSON.parse(await readFile(join(app.appRoot, "node_modules", path, "package.json"), "utf8"))
        .dependencies as Record<string, string> | undefined;
    expect((await manifest("eve"))?.rolldown).toBeDefined();
    expect((await manifest("eve"))?.nitro).toBeUndefined();
    expect(existsSync(join(app.appRoot, "node_modules", "nitro"))).toBe(false);
    const { stdout: rolldownInstances } = await runFile("npm", ["query", "#rolldown"], {
      cwd: app.appRoot,
    });
    expect(JSON.parse(rolldownInstances)).toHaveLength(1);

    const hostedFiles = await readdir(join(app.appRoot, ".output"), { recursive: true });
    expect(
      hostedFiles.filter((file) => /(?:^|[/\\])(?:@?rolldown|unstorage)(?:[/\\.+]|$)/.test(file)),
    ).toEqual([]);
  }, 240_000);

  it("accepts a JustBash session from a standalone Vercel function", async () => {
    const app = await scenarioApp({
      dependencies: { "just-bash": "3.6.4" },
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";
export default defineAgent({ model: "openai/gpt-5.4", experimental: { workflow: { world: "local" } } });`,
        "agent/channels/eve.ts": `import { eveChannel } from "eve/channels/eve";
export default eveChannel({ auth: () => ({ authenticator: "fixture", principalId: "fixture", principalType: "user" }) });`,
        "agent/instructions.md": "You are a test agent.\n",
        "agent/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";
export const environment = JustBashSandbox.environment({ autoInstall: false });
export default defineSandbox(() => environment.open());`,
      },
      installDependencies: true,
      name: "packed-just-bash-vercel",
      packageManager: "npm",
    });
    const env = { ...process.env, VERCEL: "1", VERCEL_DEPLOYMENT_ID: "" };
    await runFile(process.execPath, [join(app.appRoot, "node_modules/eve/bin/eve.js"), "build"], {
      cwd: app.appRoot,
      env,
      maxBuffer: 20 * 1024 * 1024,
    });

    const readFunctionEnvironment = async (functionPath: string) =>
      (
        JSON.parse(
          await readFile(
            join(app.appRoot, ".vercel/output/functions", functionPath, ".vc-config.json"),
            "utf8",
          ),
        ) as { readonly environment?: Record<string, string> }
      ).environment;

    const flowFunctionEnv = await readFunctionEnvironment(
      `${EVE_WORKFLOW_FLOW_ROUTE_PATH.slice(1)}.func`,
    );
    const serverFunctionEnv = await readFunctionEnvironment("__server.func");
    expect(flowFunctionEnv?.[EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV]).toBe("1");
    expect(serverFunctionEnv?.[EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV]).toBeUndefined();

    const functionRoot = await scratchDirectory("eve-just-bash-function-");
    await cp(join(app.appRoot, ".vercel/output/functions/__server.func"), functionRoot, {
      recursive: true,
      verbatimSymlinks: true,
    });
    const serverEnv: NodeJS.ProcessEnv = {
      ...env,
      NODE_PATH: "",
      NODE_OPTIONS: "",
      VERCEL_DEPLOYMENT_ID: "dpl_just_bash_fixture",
    };
    for (const key of Object.keys(flowFunctionEnv ?? {})) {
      delete serverEnv[key];
    }
    const { stdout, stderr } = await runFile(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
import { once } from "node:events";
import { writeSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";

const server = createServer(async (req, res) => {
  const request = new Request(new URL(req.url, origin), {
    method: req.method,
    headers: req.headers,
    ...(req.method !== "GET" && req.method !== "HEAD" && {
      body: Readable.toWeb(req), duplex: "half",
    }),
  });
  const response = await handler.fetch(request, { waitUntil() {} });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body).pipe(res);
  else res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = \`http://127.0.0.1:\${server.address().port}\`;
process.env.WORKFLOW_LOCAL_BASE_URL = origin;
const { default: handler } = await import("./index.mjs");
const unguardedFlow = await fetch(origin + ${JSON.stringify(EVE_WORKFLOW_FLOW_ROUTE_PATH)}, {
  method: "POST",
  body: "{}",
  headers: { "content-type": "application/json" },
  signal: AbortSignal.timeout(20_000),
});
Object.assign(process.env, ${JSON.stringify(flowFunctionEnv ?? {})});
const response = await fetch(origin + "/eve/v1/session", {
  method: "POST",
  signal: AbortSignal.timeout(20_000),
});
writeSync(
  1,
  JSON.stringify({
    unguardedFlowStatus: unguardedFlow.status,
    status: response.status,
    body: await response.json(),
  }),
);
process.exit();
`,
      ],
      {
        cwd: functionRoot,
        env: serverEnv,
        timeout: 30_000,
      },
    );
    expect(JSON.parse(stdout), stderr).toMatchObject({
      unguardedFlowStatus: 404,
      status: 202,
      body: { ok: true, sessionId: expect.stringMatching(/^wrun_/) },
    });
  }, 120_000);
});
