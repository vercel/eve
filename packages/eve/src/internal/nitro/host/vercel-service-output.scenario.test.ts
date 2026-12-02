import { chmod, cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolvePackageRoot } from "#internal/application/package.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { buildApplication } from "#internal/nitro/host.js";
import { EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH } from "#internal/schedules/consumer-route.js";
import { createSandboxEnvironmentHarness } from "#internal/testing/sandbox-provider-harness.js";
import {
  useTemporaryAppRoots,
  useTemporaryDirectories,
} from "#internal/testing/use-temporary-app-roots.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#internal/workflow-bundle/flow-route.js";
import { deriveEveScheduleQueueTopic } from "#runtime/schedules/queue-namespace.js";
import { deriveEveWorkflowQueueTopic } from "#internal/workflow/queue-namespace.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

const createAppRoot = useTemporaryAppRoots();
const createScratchDirectory = useTemporaryDirectories();
const AGENT_NAME = "service-output-agent";

describe("Vercel service build output", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps each queue consumer's own function, trigger, and route", async () => {
    const { appRoot } = await createAppRoot("eve-vercel-service-output-", {
      packageName: AGENT_NAME,
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n`,
        "agent/instructions.md": "Keep reminders.\n",
        [`agent/schedules/${"nightly-".repeat(24)}digest.ts`]: [
          'import { defineSchedule } from "eve/schedules";',
          'export default defineSchedule({ cron: "0 0 * * *", content: "Send the digest." });',
          "",
        ].join("\n"),
        "agent/schedules/reminders.ts": [
          'import { defineDynamicSchedules } from "eve/schedules";',
          "const anyInput = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };",
          "export default defineDynamicSchedules({",
          "  inputSchema: anyInput,",
          "  tool: false,",
          "  auth: ({ principal }) => ({ attributes: {}, authenticator: principal.authenticator,",
          "    principalId: principal.principalId, principalType: principal.type }),",
          "  async run() {},",
          "});",
          "",
        ].join("\n"),
        "vercel.json": JSON.stringify({
          experimentalServices: {
            eve: { entrypoint: ".", framework: "eve", routePrefix: "/_eve_internal/eve" },
            web: { entrypoint: ".", framework: "nuxtjs", routePrefix: "/" },
          },
        }),
      },
    });

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
    const config = JSON.parse(await readFile(join(outputDir, "config.json"), "utf8")) as {
      readonly routes: readonly { readonly dest?: string }[];
    };

    for (const [route, topic] of [
      [EVE_WORKFLOW_FLOW_ROUTE_PATH, deriveEveWorkflowQueueTopic(AGENT_NAME)],
      [EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH, deriveEveScheduleQueueTopic(AGENT_NAME)],
    ] as const) {
      const functionConfig = JSON.parse(
        await readFile(
          join(outputDir, "functions", `${route.slice(1)}.func`, ".vc-config.json"),
          "utf8",
        ),
      ) as { readonly experimentalTriggers?: readonly { readonly topic?: string }[] };
      expect(functionConfig.experimentalTriggers).toEqual([expect.objectContaining({ topic })]);
      expect(config.routes).toContainEqual(expect.objectContaining({ dest: route }));
    }
  });

  it("stages prepared just-bash templates into Vercel function outputs without stale cache entries", async () => {
    const { appRoot } = await createAppRoot("eve-vercel-just-bash-output-", {
      packageName: "just-bash-service-agent",
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n`,
        "agent/instructions.md": "Use the sandbox.\n",
        "agent/skills/probe.md": "---\ndescription: Probe the sandbox.\n---\nProbe skill.\n",
        "agent/sandbox.ts": [
          'import { defineSandbox } from "eve/sandbox";',
          'import { JustBashSandbox } from "eve/sandbox/just-bash";',
          "export const environment = JustBashSandbox.environment({",
          "  prepare: async (sandbox) => {",
          '    await sandbox.writeTextFile({ content: "prepared-value\\n", path: "prepared.txt" });',
          "  },",
          "});",
          "export default defineSandbox(() => environment.open());",
          "",
        ].join("\n"),
        "vercel.json": JSON.stringify({
          experimentalServices: {
            eve: { entrypoint: ".", framework: "eve", routePrefix: "/_eve_internal/eve" },
            web: { entrypoint: ".", framework: "nuxtjs", routePrefix: "/" },
          },
        }),
      },
    });
    await symlink(
      join(resolvePackageRoot(), "node_modules", "just-bash"),
      join(appRoot, "node_modules", "just-bash"),
      "junction",
    );
    const staleTemplateDir = join(
      resolveSandboxCacheDirectory(appRoot),
      "just-bash",
      "templates",
      "stale0000000000000000000",
    );
    const staleSessionDir = join(
      resolveSandboxCacheDirectory(appRoot),
      "just-bash",
      "sessions",
      "stale0000000000000000000",
    );
    await mkdir(staleTemplateDir, { recursive: true });
    await writeFile(join(staleTemplateDir, "marker.txt"), "stale");
    await mkdir(staleSessionDir, { recursive: true });
    await writeFile(join(staleSessionDir, "marker.txt"), "stale");

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    vi.stubEnv(
      "VERCEL_OIDC_TOKEN",
      `header.${Buffer.from(JSON.stringify({ owner_id: "team_test", project_id: "prj_test" })).toString("base64url")}.signature`,
    );
    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: false });

    const serverFuncDir = join(outputDir, "functions", "eve", "__server.func");
    const flowFuncDir = join(
      outputDir,
      "functions",
      `${EVE_WORKFLOW_FLOW_ROUTE_PATH.slice(1)}.func`,
    );
    const deployedTaskRoot = await createScratchDirectory("eve-vercel-var-task-");
    await cp(serverFuncDir, deployedTaskRoot, { recursive: true, verbatimSymlinks: true });

    const buildTemplateKeys = await readdir(
      join(resolveSandboxCacheDirectory(appRoot), "just-bash", "templates"),
    );
    const [templateKey] = buildTemplateKeys.filter((key) => key !== "stale0000000000000000000");
    expect(templateKey).toBeDefined();

    const flowTemplateKeys = await readdir(
      join(resolveSandboxCacheDirectory(flowFuncDir), "just-bash", "templates"),
    );
    expect(flowTemplateKeys).toEqual([templateKey]);

    await rm(appRoot, { force: true, recursive: true });

    await expect(
      readFile(
        join(
          resolveSandboxCacheDirectory(deployedTaskRoot),
          "just-bash",
          "sessions",
          "stale0000000000000000000",
          "marker.txt",
        ),
        "utf8",
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const readOnlyDirs = [
      join(resolveSandboxCacheDirectory(deployedTaskRoot), "just-bash"),
      resolveSandboxCacheDirectory(deployedTaskRoot),
      join(deployedTaskRoot, ".eve"),
      deployedTaskRoot,
    ];
    const provider = createSandboxEnvironmentHarness(JustBashSandbox.environment());
    try {
      if (process.platform !== "win32") {
        for (const directory of readOnlyDirs) {
          await chmod(directory, 0o555);
        }
      }
      const started = await provider.start({
        appRoot: deployedTaskRoot,
        prepared: { templateKey: templateKey! },
        sandboxName: "session-deployed-vercel",
        storagePath: resolveSandboxCacheDirectory(deployedTaskRoot),
      });
      await expect(started.sandbox.readTextFile({ path: "prepared.txt" })).resolves.toBe(
        "prepared-value\n",
      );
      await started.sandbox.writeTextFile({ content: "live-write", path: "live.txt" });
      await expect(started.sandbox.readTextFile({ path: "live.txt" })).resolves.toBe("live-write");
      await started.connection.stop();
      await provider.endSession({
        appRoot: deployedTaskRoot,
        sandboxName: "session-deployed-vercel",
        state: started.state,
        storagePath: resolveSandboxCacheDirectory(deployedTaskRoot),
      });
    } finally {
      if (process.platform !== "win32") {
        for (const directory of [...readOnlyDirs].reverse()) {
          await chmod(directory, 0o755).catch(() => {});
        }
      }
    }
  });
});
