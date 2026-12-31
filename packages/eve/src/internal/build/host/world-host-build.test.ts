import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";

import { registerBuildCommand } from "#cli/commands/build.js";
import { registerProjectCommands } from "#cli/commands/register-project-commands.js";
import { createRuntimePluginSource } from "#internal/build/host/runtime-plugin.js";
import { createEveVercelOptions } from "#internal/build/host/vercel-build-output-config.js";
import { createHostRouteTable } from "#routes/host-route-table.js";
import {
  deriveEveWorldQueueTopic,
  EVE_HOST_ENV,
  EVE_WORLD_QUEUE_ROUTE_PATH,
} from "#shared/host-mode.js";
import { EVE_WORKFLOW_FLOW_ROUTE_PATH } from "#hosts/workflow/flow-route.js";
import { deployProject } from "#setup/boxes/deploy-project.js";
import { inProjectSetupState } from "#setup/flows/in-project.js";

describe("world host build & CLI wiring", () => {
  it("emits world-queue route instead of workflow route when host is world", () => {
    const table = createHostRouteTable({
      agentConfig: { model: "anthropic/claude-sonnet-4-5", name: "dogfood-agent" },
      channelRoutes: { effective: [], preflight: [], shadowed: [] },
      host: "world",
      mode: "production",
      scheduleRegistrations: [],
      vercel: true,
    });

    expect(table.routes.find((r) => r.kind === "workflow")).toBeUndefined();
    expect(table.routes.find((r) => r.kind === "world-queue")).toEqual({
      kind: "world-queue",
      method: "POST",
      path: EVE_WORLD_QUEUE_ROUTE_PATH,
      vercelFunction: "world-queue",
    });

    const vercelOptions = createEveVercelOptions({
      agentName: "dogfood-agent",
      enabled: true,
      host: "world",
      routeTable: table,
    });

    expect(vercelOptions?.functionRules[EVE_WORKFLOW_FLOW_ROUTE_PATH]).toBeUndefined();
    expect(vercelOptions?.functionRules[EVE_WORLD_QUEUE_ROUTE_PATH]).toEqual({
      environment: { [EVE_HOST_ENV]: "world" },
      experimentalTriggers: [
        {
          consumer: "default",
          initialDelaySeconds: 0,
          retryAfterSeconds: 5,
          topic: deriveEveWorldQueueTopic("dogfood-agent"),
          type: "queue/v2beta",
        },
      ],
      maxDuration: "max",
    });
  });

  it("renders world runtime plugin without workflow world installation", () => {
    const source = createRuntimePluginSource(
      { host: "world", lazyWorkflowWorld: false, workflowSandbox: false },
      {
        bootstrapPath: "/tmp/bootstrap.mjs",
        workflowWorldPluginPath: "/tmp/workflow-world-plugin.mjs",
      },
    );

    expect(source).toContain("/tmp/bootstrap.mjs");
    expect(source).toContain("closeProductionWorldHosts");
    expect(source).not.toContain("workflow-world-plugin.mjs");
    expect(source).not.toContain("closeInstalledWorkflowWorld");
  });

  it("keeps --host hidden from eve build and eve deploy --help output", () => {
    const program = new Command();
    const applicationContext = {
      resolve: vi.fn(async () => ({}) as never),
      resolveAgent: vi.fn(async () => ({ kind: "standalone" as const })),
      root: "/tmp/app",
    };
    registerBuildCommand({
      applicationContext: applicationContext as never,
      logger: { log: vi.fn() },
      program,
    });
    registerProjectCommands({
      applicationContext: applicationContext as never,
      logger: { error: vi.fn(), log: vi.fn() },
      program,
    });

    const buildHelp = program.commands.find((c) => c.name() === "build")!.helpInformation();
    const deployHelp = program.commands.find((c) => c.name() === "deploy")!.helpInformation();
    expect(buildHelp).not.toContain("--host");
    expect(deployHelp).not.toContain("--host");
  });

  it("forwards --build-env EVE_HOST=world to vercel deploy when host is world", async () => {
    const runVercel = vi.fn(async () => true);
    const box = deployProject({
      deps: {
        detectDeployment: vi.fn(async () => ({
          productionUrl: "https://dogfood.vercel.app",
          state: "deployed" as const,
        })),
        detectPackageManager: vi.fn(async () => ({ kind: "pnpm" as const, source: "lockfile" as const })),
        runPackageManagerInstall: vi.fn() as never,
        runVercel: runVercel as never,
        syncHostFrameworkPreset: vi.fn(async () => {}),
      },
      headless: true,
      host: "world",
      prompter: {
        log: {
          commandOutput: vi.fn(),
          error: vi.fn(),
          info: vi.fn(),
          message: vi.fn(),
          success: vi.fn(),
          warning: vi.fn(),
        },
      },
    });

    const state = inProjectSetupState(
      "/tmp/dogfood",
      { kind: "linked", projectId: "prj_1" },
      { deploymentDependenciesInstalled: true, deploymentPending: true },
    );

    await box.perform({
      input: { headless: true },
      signal: undefined,
      state,
    } as never);

    expect(runVercel).toHaveBeenCalledWith(
      expect.arrayContaining(["deploy", "--prod", "--build-env", "EVE_HOST=world"]),
      expect.objectContaining({
        extraEnv: expect.objectContaining({ EVE_HOST: "world" }),
      }),
    );
  });
});
