import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV,
  EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV,
} from "#internal/application/build-output-environment.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { buildApplication } from "#internal/build/host.js";
import { VERCEL_DOT_SEGMENT_ROUTE } from "#internal/build/host/vercel-build-output-config.js";
import { EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH } from "#schedules/internal/consumer-route.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#protocol/routes.js";
import { deriveEveScheduleQueueTopic } from "#schedules/runtime/queue-namespace.js";
import { deriveEveWorkflowQueueTopic } from "#hosts/workflow/runtime/queue-namespace.js";

const createAppRoot = useTemporaryAppRoots();
const AGENT_NAME = "service-output-agent";

describe("Vercel service build output", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps each queue consumer's own private function and trigger", async () => {
    const { appRoot } = await createAppRoot("eve-vercel-service-output-", {
      packageName: AGENT_NAME,
      files: {
        "agent/agent.ts": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini", experimental: { workflow: { vm: "quickjs" } } });\n`,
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
      readonly routes: readonly {
        readonly dest?: string;
        readonly src?: string;
        readonly status?: number;
      }[];
    };

    expect(config.routes[0]).toEqual(VERCEL_DOT_SEGMENT_ROUTE);

    for (const [route, topic, expectedEnv, forbiddenEnv] of [
      [
        EVE_WORKFLOW_FLOW_ROUTE_PATH,
        deriveEveWorkflowQueueTopic(AGENT_NAME),
        EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV,
        EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV,
      ],
      [
        EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH,
        deriveEveScheduleQueueTopic(AGENT_NAME),
        EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV,
        EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV,
      ],
    ] as const) {
      const functionConfig = JSON.parse(
        await readFile(
          join(outputDir, "functions", `${route.slice(1)}.func`, ".vc-config.json"),
          "utf8",
        ),
      ) as {
        readonly environment?: Record<string, string>;
        readonly experimentalTriggers?: readonly { readonly topic?: string }[];
      };
      expect(functionConfig.experimentalTriggers).toEqual([expect.objectContaining({ topic })]);
      expect(functionConfig.environment?.[expectedEnv]).toBe("1");
      expect(functionConfig.environment?.[forbiddenEnv]).toBeUndefined();
      expect(config.routes).not.toContainEqual(expect.objectContaining({ dest: route }));
    }

    for (const nonQueueFunc of ["eve/__server.func", "_vercel/tasks.func"]) {
      const functionConfig = JSON.parse(
        await readFile(join(outputDir, "functions", nonQueueFunc, ".vc-config.json"), "utf8"),
      ) as { readonly environment?: Record<string, string> };
      expect(functionConfig.environment?.[EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV]).toBeUndefined();
      expect(
        functionConfig.environment?.[EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV],
      ).toBeUndefined();
    }

    await expect(
      readdir(
        join(
          outputDir,
          "functions",
          `${EVE_WORKFLOW_FLOW_ROUTE_PATH.slice(1)}.func`,
          "__workflow_assets",
        ),
      ),
    ).resolves.toContain("quickjs.wasm");
    for (const nonFlowFunc of [
      "eve/__server.func",
      `${EVE_SCHEDULE_COLLECTION_CONSUMER_ROUTE_PATH.slice(1)}.func`,
      "_vercel/tasks.func",
    ]) {
      await expect(
        readdir(join(outputDir, "functions", nonFlowFunc, "__workflow_assets")),
      ).rejects.toMatchObject({ code: "ENOENT" });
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
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: false });

    const serverFuncDir = join(outputDir, "functions", "eve", "__server.func");
    const flowFuncDir = join(
      outputDir,
      "functions",
      `${EVE_WORKFLOW_FLOW_ROUTE_PATH.slice(1)}.func`,
    );

    const buildTemplateKeys = await readdir(
      join(resolveSandboxCacheDirectory(appRoot), "just-bash", "templates"),
    );
    const [templateKey] = buildTemplateKeys.filter((key) => key !== "stale0000000000000000000");
    expect(templateKey).toBeDefined();

    for (const functionDir of [serverFuncDir, flowFuncDir]) {
      const stagedCacheDir = resolveSandboxCacheDirectory(functionDir);
      await expect(readdir(join(stagedCacheDir, "just-bash", "templates"))).resolves.toEqual([
        templateKey,
      ]);
      await expect(readdir(join(stagedCacheDir, "just-bash", "sessions"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }

    await expect(
      readFile(
        join(
          resolveSandboxCacheDirectory(serverFuncDir),
          "just-bash",
          "templates",
          templateKey!,
          "fs",
          "workspace",
          "prepared.txt",
        ),
        "utf8",
      ),
    ).resolves.toBe("prepared-value\n");
  });
});
