import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EveProjectContext } from "#internal/project-context.js";
import { createFakePrompter } from "#internal/testing/fake-prompter.js";
import { WizardCancelledError } from "#setup/step.js";
import {
  browseRegistryCatalog,
  installRegistryItem,
  runAddCommand,
  runRegistryAddCommand,
  runRegistryListCommand,
  runRegistrySearchCommand,
  resolveOfficialRegistryUrl,
  runRegistryViewCommand,
  type RegistryCommandLogger,
} from "./registry.js";
import type {
  RegistrySetupCommand,
  RegistrySetupCommandOptions,
} from "./registry-setup-command.js";

const {
  addRegistryItems,
  applyPackageManagerWorkspaceConfiguration,
  getRegistryItems,
  isEveProject,
  prepareDeclaredPnpmBuildPolicy,
  readFile,
  resolveEveProjectContext,
  resolveInstalledPackageInfo,
  unlink,
  searchRegistries,
  stat,
  writeFile,
} = vi.hoisted(() => ({
  addRegistryItems: vi.fn(),
  applyPackageManagerWorkspaceConfiguration: vi.fn(),
  getRegistryItems: vi.fn(),
  isEveProject: vi.fn(),
  prepareDeclaredPnpmBuildPolicy: vi.fn(async () => true),
  readFile: vi.fn(),
  resolveEveProjectContext: vi.fn(async (appRoot: string): Promise<EveProjectContext> => ({
    appRoot,
    environmentRoot: appRoot,
    kind: "standalone",
  })),
  resolveInstalledPackageInfo: vi.fn(() => ({ name: "eve", version: "0.27.8" })),
  unlink: vi.fn(),
  searchRegistries: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("#compiled/shadcn-registry/index.js", () => ({
  addRegistryItems,
  getRegistryItems,
  searchRegistries,
}));

vi.mock("#setup/scaffold/index.js", () => ({ isEveProject }));
vi.mock("#internal/project-context.js", () => ({ resolveEveProjectContext }));
vi.mock("./registry-pnpm-build-policy-flow.js", () => ({ prepareDeclaredPnpmBuildPolicy }));
vi.mock("#setup/scaffold/workspace-root.js", () => ({ applyPackageManagerWorkspaceConfiguration }));
vi.mock("#internal/application/package.js", () => ({ resolveInstalledPackageInfo }));
vi.mock("node:fs/promises", () => ({ readFile, stat, unlink, writeFile }));

function createLogger(): RegistryCommandLogger & { errors: string[]; logs: string[] } {
  const errors: string[] = [];
  const logs: string[] = [];
  return {
    errors,
    logs,
    error: (message) => errors.push(message),
    log: (message) => logs.push(message),
  };
}

describe("registry commands", () => {
  beforeEach(() => {
    delete process.env.EVE_DEV_OFFICIAL_REGISTRY_URL;
    vi.clearAllMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ items: [] }))),
    );
    isEveProject.mockResolvedValue(true);
    resolveEveProjectContext.mockImplementation(async (appRoot: string) => ({
      appRoot,
      environmentRoot: appRoot,
      kind: "standalone",
    }));
    getRegistryItems.mockResolvedValue([]);
    stat.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    readFile.mockResolvedValue(
      JSON.stringify({
        name: "project",
        registries: { "@acme": "https://example.com/r/{name}.json" },
      }),
    );
  });

  afterEach(() => {
    delete process.env.EVE_DEV_OFFICIAL_REGISTRY_URL;
    process.exitCode = undefined;
    vi.unstubAllGlobals();
  });

  it("normalizes the explicit development official-registry override", () => {
    expect(resolveOfficialRegistryUrl("http://localhost:4173/r/")).toBe("http://localhost:4173/r");
  });

  it.each([
    ["invalid URL", "not a URL"],
    ["unsupported protocol", "file:///tmp/registry"],
    ["credentials", "https://user:password@example.com/r"],
    ["query", "https://example.com/r?token=secret"],
    ["fragment", "https://example.com/r#preview"],
  ])("rejects a development official-registry override with %s", (_reason, value) => {
    expect(() => resolveOfficialRegistryUrl(value)).toThrow(/EVE_DEV_OFFICIAL_REGISTRY_URL/);
  });

  it("installs official items through the registry SDK", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([{ name: "extension/browser", type: "registry:item" }]);

    await runAddCommand(logger, "/project", "extension/browser", {
      overwrite: true,
    });

    expect(getRegistryItems).toHaveBeenCalledWith(["https://eve.dev/r/extension/browser.json"], {
      config: {
        registries: {
          "@skills": "https://www.skills.sh/r/{name}?agent=eve",
          "@acme": "https://example.com/r/{name}.json",
        },
      },
    });
    expect(addRegistryItems).toHaveBeenCalledWith(["https://eve.dev/r/extension/browser.json"], {
      config: {
        registries: {
          "@skills": "https://www.skills.sh/r/{name}?agent=eve",
          "@acme": "https://example.com/r/{name}.json",
        },
      },
      cwd: "/project",
      overwrite: true,
      silent: undefined,
    });
    expect(logger.errors).toEqual([]);
  });

  it("reads registry configuration from a workspace package while targeting its agent", async () => {
    const logger = createLogger();
    const appRoot = "/project/agents/support";
    resolveEveProjectContext.mockResolvedValue({
      environmentRoot: "/project",
      kind: "workspace-member",
      member: { appRoot, name: "support" },
      workspace: {
        root: "/project",
        members: [{ appRoot, name: "support" }],
      },
    });
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/teams",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "teams"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      appRoot,
      "channel/teams",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(readFile).toHaveBeenCalledWith("/project/package.json", "utf8");
    expect(addRegistryItems).toHaveBeenCalledWith(["https://eve.dev/r/channel/teams.json"], {
      config: expect.any(Object),
      cwd: appRoot,
      overwrite: undefined,
      silent: undefined,
    });
    expect(runSetupCommand).toHaveBeenCalledWith(
      appRoot,
      expect.any(Object),
      "channel/teams",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
  });

  it("prepares declared pnpm build policy before installing", async () => {
    const logger = createLogger();
    const buildScripts = [
      {
        packages: ["node-liblzma", "@mongodb-js/zstd"],
        optional: true,
        recommendedAction: "ignore-optional",
        reason: "Optional accelerators are not required.",
      },
    ];
    getRegistryItems.mockResolvedValue([
      {
        name: "experimental/tool",
        type: "registry:item",
        meta: { eve: { install: { pnpm: { buildScripts } } } },
      },
    ]);

    await runAddCommand(logger, "/project", "experimental/tool", {});

    expect(prepareDeclaredPnpmBuildPolicy).toHaveBeenCalledWith({
      logger,
      appRoot: "/project",
      item: "experimental/tool",
      policies: buildScripts,
      options: {},
    });
    expect(prepareDeclaredPnpmBuildPolicy.mock.invocationCallOrder[0]).toBeLessThan(
      addRegistryItems.mock.invocationCallOrder[0]!,
    );
  });

  it("propagates an interactive build-policy abort without reporting an install", async () => {
    const { prompter } = createFakePrompter();
    getRegistryItems.mockResolvedValue([
      {
        name: "experimental/tool",
        type: "registry:item",
        meta: {
          eve: {
            install: {
              pnpm: {
                buildScripts: [
                  {
                    packages: ["optional-package"],
                    optional: true,
                    recommendedAction: "ignore-optional",
                    reason: "Optional package is not required.",
                  },
                ],
              },
            },
          },
        },
      },
    ]);
    prepareDeclaredPnpmBuildPolicy.mockResolvedValueOnce(false);

    await expect(
      installRegistryItem("/project", "experimental/tool", { prompter }),
    ).rejects.toBeInstanceOf(WizardCancelledError);
    expect(addRegistryItems).not.toHaveBeenCalled();
  });

  it("reports completion after installing an item without setup headlessly", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([{ name: "extension/browser", type: "registry:item" }]);

    await runAddCommand(logger, "/project", "extension/browser", { nonInteractive: true });

    expect(JSON.parse(logger.logs[0]!)).toEqual({
      version: 1,
      type: "completed",
      item: "extension/browser",
      completedItems: ["extension/browser"],
    });
  });

  it("silences registry SDK stdout noise in non-interactive mode", async () => {
    const stdout: string[] = [];
    const errors: string[] = [];
    const consoleLog = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(" "));
    });
    const logger: RegistryCommandLogger = {
      log: (message) => console.log(message),
      error: (message) => errors.push(message),
    };
    getRegistryItems.mockResolvedValue([{ name: "instrumentation/jaeger", type: "registry:item" }]);
    addRegistryItems.mockImplementationOnce(async () => {
      console.log("  - agent/instrumentation/jaeger.ts");
    });

    try {
      await runAddCommand(logger, "/project", "instrumentation/jaeger", { nonInteractive: true });
    } finally {
      consoleLog.mockRestore();
    }

    expect(addRegistryItems).toHaveBeenCalledWith(
      ["https://eve.dev/r/instrumentation/jaeger.json"],
      expect.objectContaining({ silent: true }),
    );
    expect(errors).toEqual([]);
    expect(stdout.map((line) => JSON.parse(line))).toEqual([
      {
        version: 1,
        type: "completed",
        item: "instrumentation/jaeger",
        completedItems: ["instrumentation/jaeger"],
      },
    ]);
  });

  it("emits setup progress, forwarded external actions, and blocked events as stdout NDJSON", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(
      async (
        _appRoot: string,
        _setup: RegistrySetupCommand,
        _item: string,
        options?: RegistrySetupCommandOptions,
      ) => {
        options?.prompter.intro("Set up Slack", "Slack app mentions and DMs");
        options?.prompter.log.message("Checking Vercel setup...");
        options?.prompter.log.info(
          "Vercel CLI not found; choose Vercel Connect or portable credentials.",
        );
        options?.prompter.log.warning("Region fallback");
        options?.prompter.note("Save token", "Next steps", { tone: "warning" });
        options?.prompter.log.commandOutput("plain child stderr noise");
        options?.prompter.log.commandOutput(
          JSON.stringify({
            version: 1,
            type: "external_action",
            id: "act-1",
            blocking: true,
            message: "Authorize",
            url: "https://example.com",
          }),
        );
        options?.prompter.log.commandOutput(
          JSON.stringify({ version: 1, type: "external_action_resolved", id: "act-1" }),
        );
        return {
          kind: "blocked" as const,
          blocker: {
            status: "input_required" as const,
            question: {
              key: "slack-credentials",
              kind: "select" as const,
              message: "How would you like to configure Slack?",
              required: true,
              options: [{ id: "portable", label: "Use portable credentials" }],
            },
          },
        };
      },
    );
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/slack",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "slack"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { nonInteractive: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(logger.errors).toEqual([]);
    expect(process.exitCode).toBe(2);
    expect(logger.logs.map((line) => JSON.parse(line))).toEqual([
      { version: 1, type: "progress", message: "Installed channel/slack" },
      { version: 1, type: "progress", message: "Set up Slack: Slack app mentions and DMs" },
      { version: 1, type: "progress", message: "Checking Vercel setup..." },
      {
        version: 1,
        type: "progress",
        message: "Vercel CLI not found; choose Vercel Connect or portable credentials.",
      },
      { version: 1, type: "progress", level: "warning", message: "Region fallback" },
      { version: 1, type: "progress", level: "warning", message: "Next steps: Save token" },
      {
        version: 1,
        type: "external_action",
        id: "act-1",
        blocking: true,
        message: "Authorize",
        url: "https://example.com",
      },
      { version: 1, type: "external_action_resolved", id: "act-1" },
      {
        version: 1,
        type: "blocked",
        item: "channel/slack",
        installed: true,
        completedItems: [],
        status: "input_required",
        question: {
          key: "slack-credentials",
          kind: "select",
          message: "How would you like to configure Slack?",
          required: true,
          options: [{ id: "portable", label: "Use portable credentials" }],
        },
        next: {
          command: "eve",
          args: [
            "add",
            "channel/slack",
            "--non-interactive",
            "--skip-install",
            "--answer",
            "slack-credentials=<JSON value>",
          ],
        },
      },
    ]);
  });

  it("emits setup facts as NDJSON progress before completion in non-interactive mode", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({
      kind: "completed" as const,
      facts: [{ label: "Text your agent", value: "+15550000000", kind: "phone" as const }],
    }));
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/photon-imessage",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "photon"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/photon-imessage",
      { nonInteractive: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(logger.errors).toEqual([]);
    expect(logger.logs.map((line) => JSON.parse(line))).toEqual([
      { version: 1, type: "progress", message: "Installed channel/photon-imessage" },
      { version: 1, type: "progress", message: "Text your agent: +15550000000" },
      {
        version: 1,
        type: "completed",
        item: "channel/photon-imessage",
        completedItems: ["channel/photon-imessage"],
      },
    ]);
  });

  it("emits setup failures to stdout NDJSON in non-interactive mode", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => {
      throw new Error("Setup exploded");
    });
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/slack",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "slack"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { nonInteractive: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(logger.errors).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(logger.logs.map((line) => JSON.parse(line))).toEqual([
      { version: 1, type: "progress", message: "Installed channel/slack" },
      {
        version: 1,
        type: "failed",
        item: "channel/slack",
        completedItems: [],
        message: "Setup exploded",
        next: {
          command: "eve",
          args: ["add", "channel/slack", "--non-interactive", "--skip-install"],
        },
      },
    ]);
  });

  it("emits a failed NDJSON event instead of plain suggestions when an item is not found headlessly", async () => {
    const logger = createLogger();
    getRegistryItems.mockRejectedValue(
      Object.assign(new Error("The item was not found."), { code: "NOT_FOUND" }),
    );
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "https://eve.dev/r/registry.json",
          name: "channel/slack",
          addCommandArgument: "https://eve.dev/r/channel/slack.json",
          description: "Connect an eve agent to Slack.",
        },
      ],
      pagination: { total: 1, offset: 0, limit: 5, hasMore: false },
    });

    await runAddCommand(logger, "/project", "channels/slack", { nonInteractive: true });

    expect(process.exitCode).toBe(1);
    expect(searchRegistries).not.toHaveBeenCalled();
    expect(logger.logs.map((line) => JSON.parse(line))).toEqual([
      {
        version: 1,
        type: "failed",
        item: "channels/slack",
        completedItems: [],
        message: "The item was not found.",
      },
    ]);
  });

  it("rolls back project files and reports a sanitized headless install failure", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      {
        name: "extension/browser",
        type: "registry:item",
        files: [{ target: "agent/extensions/browser.ts" }],
      },
    ]);
    addRegistryItems.mockRejectedValueOnce(
      new Error("ERR_PNPM_IGNORED_BUILDS token=secret-child-output"),
    );

    await runAddCommand(logger, "/project", "extension/browser", { nonInteractive: true });

    expect(JSON.parse(logger.logs[0]!)).toEqual({
      version: 1,
      type: "failed",
      item: "extension/browser",
      completedItems: [],
      message:
        "Dependency installation stopped because pnpm requires build-script decisions. Run `pnpm approve-builds`, then retry the eve add command.",
      failureCode: "pnpm_build_policy",
      rolledBack: true,
    });
    expect(logger.logs.join("\n")).not.toContain("secret-child-output");
    expect(writeFile).toHaveBeenCalledWith("/project/package.json", expect.any(String));
    expect(logger.errors).toEqual([
      "Dependency installation stopped because pnpm requires build-script decisions. Run `pnpm approve-builds`, then retry the eve add command.",
    ]);
  });

  it("does not expose installer credentials in dependency failures", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      { name: "channel/photon-imessage", type: "registry:item" },
    ]);
    addRegistryItems.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "Command failed: pnpm add https://token@example.com\nERR_PNPM_FETCH_404 token=secret",
        ),
        {
          exitCode: 1,
          stderr: "ERR_PNPM_FETCH_404 token=secret",
        },
      ),
    );

    await runAddCommand(logger, "/project", "channel/photon-imessage", {
      silent: true,
    });

    expect(logger.errors).toEqual([
      "Dependency installation failed. Retry the eve add command in a terminal for details.",
    ]);
    expect(logger.errors.join("\n")).not.toContain("secret");
    expect(logger.errors.join("\n")).not.toContain("example.com");
  });

  it("does not echo arbitrary installer output", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      { name: "channel/photon-imessage", type: "registry:item" },
    ]);
    addRegistryItems.mockRejectedValueOnce(new Error("arbitrary secret stderr"));

    await runAddCommand(logger, "/project", "channel/photon-imessage", {
      silent: true,
    });

    expect(logger.errors).toEqual([
      "Dependency installation failed. Retry the eve add command in a terminal for details.",
    ]);
  });

  it("reports only paths that rollback could not restore", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([{ name: "extension/browser", type: "registry:item" }]);
    addRegistryItems.mockRejectedValueOnce(new Error("arbitrary secret stderr"));
    writeFile.mockRejectedValueOnce(new Error("disk full"));

    await runAddCommand(logger, "/project", "extension/browser", { nonInteractive: true });

    expect(JSON.parse(logger.logs[0]!)).toEqual({
      version: 1,
      type: "failed",
      item: "extension/browser",
      completedItems: [],
      message:
        "Dependency installation failed. Retry the eve add command in a terminal for details.",
      failureCode: "dependency_install",
      rolledBack: false,
      changed: ["package.json"],
    });
    expect(logger.logs.join("\n")).not.toContain("arbitrary secret stderr");
  });

  it("suggests matching registry items when an item is not found", async () => {
    const logger = createLogger();
    getRegistryItems.mockRejectedValue(
      Object.assign(
        new Error(
          "The item at https://eve.dev/r/channels/slack.json was not found. It may not exist at the registry.",
        ),
        { code: "NOT_FOUND" },
      ),
    );
    searchRegistries.mockImplementation(async ([source]: string[]) => ({
      items:
        source === "https://eve.dev/r/registry.json"
          ? [
              {
                registry: source,
                name: "channel/slack",
                addCommandArgument: "https://eve.dev/r/channel/slack.json",
                description: "Connect an eve agent to Slack.",
              },
            ]
          : [],
      pagination: {
        total: source === "https://eve.dev/r/registry.json" ? 1 : 0,
        offset: 0,
        limit: 5,
        hasMore: false,
      },
    }));

    await runAddCommand(logger, "/project", "channels/slack", {});

    expect(logger.errors).toEqual([
      "The item at https://eve.dev/r/channels/slack.json was not found. It may not exist at the registry.",
    ]);
    expect(searchRegistries).toHaveBeenCalledWith(
      ["https://eve.dev/r/registry.json"],
      expect.objectContaining({ limit: 5, query: "slack" }),
    );
    expect(logger.logs).toEqual([
      "Did you mean?",
      ["eve (1 result)", "  slack", "    channel/slack", "    Connect an eve agent to Slack."].join(
        "\n",
      ),
    ]);
    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("does not search for suggestions after other registry failures", async () => {
    const logger = createLogger();
    getRegistryItems.mockRejectedValue(new Error("Registry unavailable."));

    await runAddCommand(logger, "/project", "channel/slack", {});

    expect(logger.errors).toEqual(["Registry unavailable."]);
    expect(searchRegistries).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each(["web", "slack", "photon"] as const)(
    "installs the official %s item before running its declared setup",
    async (kind) => {
      const logger = createLogger();
      const prepareWebRegistryProject = vi.fn(async () => {});
      const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
      getRegistryItems.mockResolvedValue([
        {
          name: `channel/${kind}`,
          type: "registry:item",
          meta: {
            eve: {
              setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", kind] }],
            },
          },
        },
      ]);

      await runAddCommand(
        logger,
        "/project",
        `channel/${kind}`,
        { overwrite: true, yes: true },
        {
          loadSetupCommandRunner: async () => runSetupCommand,
          prepareWebRegistryProject,
        },
      );

      expect(prepareWebRegistryProject).toHaveBeenCalledTimes(kind === "web" ? 1 : 0);
      if (kind === "web") {
        expect(prepareWebRegistryProject).toHaveBeenCalledWith("/project", "next");
        expect(prepareWebRegistryProject.mock.invocationCallOrder[0]).toBeLessThan(
          addRegistryItems.mock.invocationCallOrder[0]!,
        );
      }
      expect(addRegistryItems).toHaveBeenCalledOnce();
      expect(addRegistryItems.mock.invocationCallOrder[0]).toBeLessThan(
        runSetupCommand.mock.invocationCallOrder[0]!,
      );
      expect(runSetupCommand).toHaveBeenCalledWith(
        "/project",
        {
          package: "eve",
          bin: "eve",
          args: ["integration", "setup", kind, "--yes", "--force"],
        },
        `channel/${kind}`,
        expect.objectContaining({ prompter: expect.any(Object) }),
      );
    },
  );

  it("rejects Web Chat at an unselected workspace root before mutation", async () => {
    const logger = createLogger();
    resolveEveProjectContext.mockResolvedValue({
      environmentRoot: "/project",
      kind: "workspace",
      workspace: {
        root: "/project",
        members: [{ appRoot: "/project/agents/support", name: "support" }],
      },
    });

    await runAddCommand(logger, "/project", "channel/web", {});

    expect(logger.errors).toEqual(["Web Chat setup requires a selected workspace agent."]);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getRegistryItems).not.toHaveBeenCalled();
    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("installs Web Chat at the workspace root and sets up the selected member", async () => {
    const logger = createLogger();
    const appRoot = "/project/agents/support";
    resolveEveProjectContext.mockResolvedValue({
      environmentRoot: "/project",
      kind: "workspace-member",
      member: { appRoot, name: "support" },
      workspace: {
        root: "/project",
        members: [{ appRoot, name: "support" }],
      },
    });
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/web",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      appRoot,
      "channel/web",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(addRegistryItems).toHaveBeenCalledWith(["https://eve.dev/r/channel/web.json"], {
      config: expect.any(Object),
      cwd: "/project",
      overwrite: undefined,
      silent: undefined,
    });
    expect(runSetupCommand).toHaveBeenCalledWith(
      appRoot,
      expect.any(Object),
      "channel/web",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
    expect(logger.errors).toEqual([]);
  });

  it("installs the TanStack Start files when Web Chat is answered with TanStack Start", async () => {
    const logger = createLogger();
    const prepareWebRegistryProject = vi.fn(async () => {});
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/web-tanstack",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      { nonInteractive: true, answers: { "web-framework": "tanstack" } },
      { loadSetupCommandRunner: async () => runSetupCommand, prepareWebRegistryProject },
    );

    expect(writeFile).toHaveBeenCalledWith(
      "/project/package.json",
      expect.stringContaining('"dev:web": "vite dev apps/web"'),
      "utf8",
    );
    expect(prepareWebRegistryProject).toHaveBeenCalledWith("/project", "tanstack");
    expect(getRegistryItems).toHaveBeenCalledWith(
      ["https://eve.dev/r/channel/web-tanstack.json"],
      expect.any(Object),
    );
    expect(addRegistryItems).toHaveBeenCalledWith(
      ["https://eve.dev/r/channel/web-tanstack.json"],
      expect.objectContaining({ cwd: "/project" }),
    );
    expect(runSetupCommand).toHaveBeenCalledWith(
      "/project",
      expect.objectContaining({ args: expect.arrayContaining(["integration", "setup", "web"]) }),
      "channel/web",
      expect.any(Object),
    );
    expect(logger.errors).toEqual([]);
  });

  it("installs the Next.js files when a headless install leaves the framework unanswered", async () => {
    const logger = createLogger();
    const prepareWebRegistryProject = vi.fn(async () => {});
    getRegistryItems.mockResolvedValue([{ name: "channel/web", type: "registry:item" }]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      { nonInteractive: true, skipSetup: true },
      {
        loadSetupCommandRunner: async () =>
          vi.fn(async () => ({ kind: "completed" as const, facts: [] })),
        prepareWebRegistryProject,
      },
    );

    expect(prepareWebRegistryProject).toHaveBeenCalledWith("/project", "next");
    expect(addRegistryItems).toHaveBeenCalledWith(
      ["https://eve.dev/r/channel/web.json"],
      expect.objectContaining({ cwd: "/project" }),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("reports an invalid headless framework answer before writing anything", async () => {
    const logger = createLogger();

    await runAddCommand(logger, "/project", "channel/web", {
      nonInteractive: true,
      answers: { "web-framework": "nuxt" },
    });

    expect(logger.errors).toEqual([]);
    expect(logger.logs.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        type: "blocked",
        item: "channel/web",
        installed: false,
        status: "input_required",
        question: expect.objectContaining({ key: "web-framework" }),
        issue: expect.objectContaining({ code: "invalid_answer" }),
      }),
    ]);
    expect(writeFile).not.toHaveBeenCalled();
    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
  });

  it("refuses to install a second Web Chat framework over an existing app", async () => {
    const logger = createLogger();
    stat.mockImplementation(async (path: string) => {
      if (path === "/project/apps/web/next.config.ts") return {};
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });

    await runAddCommand(logger, "/project", "channel/web", {
      nonInteractive: true,
      answers: { "web-framework": "tanstack" },
    });

    expect(logger.errors).toEqual([
      'apps/web already contains a Next.js app. Remove apps/web to switch Web Chat to TanStack Start, or answer web-framework="next".',
    ]);
    expect(writeFile).not.toHaveBeenCalled();
    expect(addRegistryItems).not.toHaveBeenCalled();
  });

  it("surfaces required deployment in non-interactive completion", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({
      kind: "completed" as const,
      facts: [],
      deploymentRequired: true as const,
    }));
    getRegistryItems.mockResolvedValue([
      {
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      { nonInteractive: true, yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(JSON.parse(logger.logs.at(-1)!)).toEqual({
      version: 1,
      type: "completed",
      item: "channel/web",
      completedItems: ["channel/web"],
      deploymentRequired: true,
      next: { command: "eve", args: ["deploy"] },
    });
  });

  it("completes the resumed setup that a blocked item hands back", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      { nonInteractive: true, skipInstall: true, answers: { phoneNumber: "+15551234567" } },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(JSON.parse(logger.logs.at(-1)!)).toEqual({
      version: 1,
      type: "completed",
      item: "channel/web",
      completedItems: ["channel/web"],
    });
  });

  it("accepts a legacy singular setup command", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        meta: {
          eve: {
            setup: { package: "eve", bin: "eve", args: ["integration", "setup", "web"] },
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(runSetupCommand).toHaveBeenCalledWith(
      "/project",
      { package: "eve", bin: "eve", args: ["integration", "setup", "web", "--yes"] },
      "channel/web",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
  });

  it("runs declared setups in order after installation", async () => {
    const logger = createLogger();
    const prompters: unknown[] = [];
    const runSetupCommand = vi.fn(
      async (
        _appRoot: string,
        _setup: RegistrySetupCommand,
        _item: string,
        options?: RegistrySetupCommandOptions,
      ) => {
        prompters.push(options?.prompter);
        return { kind: "completed" as const, facts: [] };
      },
    );
    getRegistryItems.mockResolvedValue([
      {
        meta: {
          eve: {
            setup: [
              { package: "eve", bin: "eve", args: ["integration", "setup", "linear-channel"] },
              { package: "eve", bin: "eve", args: ["integration", "connect", "linear"] },
            ],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "integration/linear",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(runSetupCommand).toHaveBeenNthCalledWith(
      1,
      "/project",
      { package: "eve", bin: "eve", args: ["integration", "setup", "linear-channel", "--yes"] },
      "integration/linear",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
    expect(runSetupCommand).toHaveBeenNthCalledWith(
      2,
      "/project",
      { package: "eve", bin: "eve", args: ["integration", "connect", "linear", "--yes"] },
      "integration/linear",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
    expect(prompters[0]).toBe(prompters[1]);
  });

  it("stops declared setups when one is cancelled", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({ kind: "cancelled" as const }));
    getRegistryItems.mockResolvedValue([
      {
        meta: {
          eve: {
            setup: [
              { package: "eve", bin: "eve", args: ["integration", "setup", "linear-channel"] },
              { package: "eve", bin: "eve", args: ["integration", "connect", "linear"] },
            ],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "integration/linear",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetupCommand },
    );

    expect(runSetupCommand).toHaveBeenCalledOnce();
    expect(logger.logs).toEqual([
      "Setup cancelled. Run `eve add integration/linear --skip-install` when you're ready.",
    ]);
  });

  it("skips setup in non-interactive use and prints the resume command", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      {},
      {
        hasInteractiveTerminal: () => false,
        loadSetupCommandRunner: async () => runSetup,
      },
    );

    expect(runSetup).not.toHaveBeenCalled();
    expect(logger.logs).toEqual([
      "Setup skipped. Run `eve add channel/slack --skip-install` when you're ready.",
    ]);
  });

  it("reports completion when non-interactive setup is skipped", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(logger, "/project", "channel/slack", {
      nonInteractive: true,
      skipSetup: true,
    });

    expect(logger.logs.map((entry) => JSON.parse(entry))).toEqual([
      { version: 1, type: "progress", message: "Installed channel/slack" },
      {
        version: 1,
        type: "completed",
        item: "channel/slack",
        completedItems: ["channel/slack"],
      },
    ]);
  });

  it("does not ask again after the TUI authorizes installation", async () => {
    const fake = createFakePrompter();
    const runSetup = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await installRegistryItem(
      "/project",
      "channel/slack",
      { prompter: fake.prompter },
      { loadSetupCommandRunner: async () => runSetup },
    );

    expect(fake.selectMessages).toEqual([]);
    expect(runSetup).toHaveBeenCalledWith(
      "/project",
      { package: "@acme/slack", bin: "eve-slack", args: ["setup"] },
      "channel/slack",
      expect.objectContaining({ prompter: fake.prompter }),
    );
  });

  it("asks before setup and prints the resume command when declined", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    const fake = createFakePrompter({ single: () => "no" });
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      {},
      {
        createPrompter: () => fake.prompter,
        hasInteractiveTerminal: () => true,
        loadSetupCommandRunner: async () => runSetup,
      },
    );

    expect(fake.selectMessages).toEqual(["Set up channel/slack now?"]);
    expect(runSetup).not.toHaveBeenCalled();
    expect(logger.logs).toEqual([
      "Setup skipped. Run `eve add channel/slack --skip-install` when you're ready.",
    ]);
  });

  it("prints the resume command when the setup CLI cancels", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => ({ kind: "cancelled" as const }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { yes: true },
      {
        loadSetupCommandRunner: async () => runSetup,
      },
    );

    expect(logger.logs).toEqual([
      "Setup cancelled. Run `eve add channel/slack --skip-install` when you're ready.",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("treats a cancellation thrown by the setup CLI like a returned one", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => {
      throw new WizardCancelledError();
    });
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetup },
    );

    expect(logger.logs).toEqual([
      "Setup cancelled. Run `eve add channel/slack --skip-install` when you're ready.",
    ]);
    expect(logger.errors).toEqual([]);
  });

  it("returns unfinished setup to the TUI as a structured resume command", async () => {
    const fake = createFakePrompter();
    const runSetup = vi.fn(async () => ({ kind: "cancelled" as const }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await expect(
      installRegistryItem(
        "/project",
        "channel/slack",
        { prompter: fake.prompter, silent: true },
        { loadSetupCommandRunner: async () => runSetup },
      ),
    ).resolves.toEqual({
      output: [],
      setupIncomplete: { resumeCommand: "eve add channel/slack --skip-install" },
    });
  });

  it("returns setup blocked on a prerequisite after install as unfinished, not failed", async () => {
    const fake = createFakePrompter();
    const prerequisite = {
      kind: "command" as const,
      code: "vercel-login",
      message: "The Vercel CLI is not logged in.",
      command: "vercel login",
    };
    const runSetup = vi.fn(async () => ({
      kind: "blocked" as const,
      blocker: { status: "prerequisite_required" as const, prerequisite },
    }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "eve", bin: "eve", args: ["integration", "setup"] }] } },
      },
    ]);

    await expect(
      installRegistryItem(
        "/project",
        "connection/notion",
        { prompter: fake.prompter, silent: true },
        { loadSetupCommandRunner: async () => runSetup },
      ),
    ).resolves.toEqual({
      output: [],
      setupIncomplete: {
        resumeCommand: "eve add connection/notion --skip-install",
        reason: "The Vercel CLI is not logged in.",
        prerequisite,
      },
    });
    expect(addRegistryItems).toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps the CLI's setup failure message and resume hint", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => {
      throw new Error("vercel connect list exited with code 1.");
    });
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { yes: true },
      { loadSetupCommandRunner: async () => runSetup },
    );

    expect(logger.errors).toEqual([
      "vercel connect list exited with code 1. Try again with `eve add channel/slack --skip-install`.",
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("runs setup directly without installing the item", async () => {
    const logger = createLogger();
    const runSetup = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        meta: { eve: { setup: [{ package: "@acme/slack", bin: "eve-slack", args: ["setup"] }] } },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "channel/slack",
      { skipInstall: true, yes: true },
      {
        loadSetupCommandRunner: async () => runSetup,
      },
    );

    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(runSetup).toHaveBeenCalledWith(
      "/project",
      { package: "@acme/slack", bin: "eve-slack", args: ["setup", "--yes"] },
      "channel/slack",
      expect.objectContaining({ prompter: expect.any(Object) }),
    );
  });

  it("rejects --overwrite with --skip-install", async () => {
    const logger = createLogger();

    await runAddCommand(logger, "/project", "channel/slack", {
      skipInstall: true,
      overwrite: true,
    });

    expect(logger.errors).toEqual(["--overwrite cannot be used with --skip-install."]);
    expect(getRegistryItems).not.toHaveBeenCalled();
    expect(addRegistryItems).not.toHaveBeenCalled();
  });

  it("rejects --skip-setup with --skip-install", async () => {
    const logger = createLogger();

    await runAddCommand(logger, "/project", "channel/slack", {
      skipInstall: true,
      skipSetup: true,
    });

    expect(logger.errors).toEqual(["--skip-install cannot be used with --skip-setup."]);
    expect(getRegistryItems).not.toHaveBeenCalled();
    expect(addRegistryItems).not.toHaveBeenCalled();
  });

  it("rejects setup for third-party items", async () => {
    const logger = createLogger();

    await runAddCommand(
      logger,
      "/project",
      "@acme/slack",
      { skipInstall: true },
      {
        loadSetupCommandRunner: vi.fn(),
      },
    );

    expect(logger.errors).toEqual([
      "Setup flows are currently supported only for official eve registry items.",
    ]);
    expect(getRegistryItems).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("does not infer setup from the item address", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([{ name: "channel/web", type: "registry:item" }]);

    await runAddCommand(
      logger,
      "/project",
      "channel/web",
      {},
      {
        loadSetupCommandRunner: async () => runSetupCommand,
      },
    );

    expect(runSetupCommand).not.toHaveBeenCalled();
    expect(addRegistryItems).toHaveBeenCalledOnce();
  });

  it("does not execute setup metadata from a URL item", async () => {
    const logger = createLogger();
    const runSetupCommand = vi.fn(async () => ({ kind: "completed" as const, facts: [] }));
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/web",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(
      logger,
      "/project",
      "https://example.com/channel/web.json",
      {},
      {
        loadSetupCommandRunner: async () => runSetupCommand,
      },
    );

    expect(runSetupCommand).not.toHaveBeenCalled();
    expect(addRegistryItems).toHaveBeenCalledOnce();
    expect(applyPackageManagerWorkspaceConfiguration).not.toHaveBeenCalled();
  });

  it("accepts any declared package binary from trusted official metadata", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/unknown",
        type: "registry:item",
        meta: {
          eve: {
            setup: [{ package: "shell-package", bin: "sh", args: ["-c", "echo nope"] }],
          },
        },
      },
    ]);

    await runAddCommand(logger, "/project", "channel/unknown", { skipSetup: true });

    expect(logger.errors).toEqual([]);
    expect(addRegistryItems).toHaveBeenCalledOnce();
  });

  it("rejects an item that requires a newer eve before installation", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      {
        name: "channel/photon-imessage",
        type: "registry:item",
        meta: {
          eve: {
            requires: ">=0.30.0",
            setup: [{ package: "eve", bin: "eve", args: ["integration", "setup", "web"] }],
          },
        },
      },
    ]);

    await runAddCommand(logger, "/project", "channel/photon-imessage", {});

    expect(logger.errors).toEqual([
      "This registry item requires eve >=0.30.0, but this project is using eve 0.27.8. Upgrade eve and run the command again.",
    ]);
    expect(addRegistryItems).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [">=0.30.0", true],
    [">=1.0.0", false],
  ])("checks an eve prerelease against requirement %s", async (requires, installs) => {
    const logger = createLogger();
    resolveInstalledPackageInfo.mockReturnValueOnce({ name: "eve", version: "1.0.0-rc.0" });
    getRegistryItems.mockResolvedValue([
      { name: "channel/photon-imessage", type: "registry:item", meta: { eve: { requires } } },
    ]);

    await runAddCommand(logger, "/project", "channel/photon-imessage", { skipSetup: true });

    expect(addRegistryItems).toHaveBeenCalledTimes(installs ? 1 : 0);
    expect(logger.errors).toEqual(
      installs
        ? []
        : [
            `This registry item requires eve ${requires}, but this project is using eve 1.0.0-rc.0. Upgrade eve and run the command again.`,
          ],
    );
  });

  it("adds namespace mappings to package.json", async () => {
    const logger = createLogger();

    await runRegistryAddCommand(logger, "/project", ["@other=https://other.example/r/{name}.json"]);

    expect(writeFile).toHaveBeenCalledWith(
      "/project/package.json",
      `${JSON.stringify(
        {
          name: "project",
          registries: {
            "@acme": "https://example.com/r/{name}.json",
            "@other": "https://other.example/r/{name}.json",
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    expect(logger.logs).toContain("Added @other to package.json.");
  });

  it("uses titles returned with a page of search results", async () => {
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "https://eve.dev/r/registry.json",
          name: "channel/photon-imessage",
          title: "Photon iMessage",
          description: "iMessage through Photon, with guided project and phone setup.",
          addCommandArgument: "https://eve.dev/r/channel/photon-imessage.json",
        },
        {
          registry: "@acme",
          name: "extension/ai-sdk-tools",
          title: "AI SDK Tools",
          addCommandArgument: "@acme/ai-sdk-tools",
        },
      ],
      pagination: { total: 2, offset: 0, limit: 2, hasMore: false },
    });

    await expect(browseRegistryCatalog("/project", { query: "sdk" })).resolves.toMatchObject({
      items: [
        {
          name: "channel/photon-imessage",
          title: "Photon iMessage",
          description: "iMessage through Photon, with guided project and phone setup.",
        },
        { name: "extension/ai-sdk-tools", title: "AI SDK Tools" },
      ],
    });
    expect(getRegistryItems).not.toHaveBeenCalled();
    expect(searchRegistries).toHaveBeenCalledWith(
      ["https://eve.dev/r/registry.json"],
      expect.objectContaining({ limit: 500, query: "sdk" }),
    );
    expect(searchRegistries).toHaveBeenCalledWith(
      ["@acme"],
      expect.objectContaining({ limit: 500, query: "sdk" }),
    );
  });

  it("omits official items marked hidden from registry search", async () => {
    readFile.mockResolvedValue(JSON.stringify({ name: "project" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [
                { name: "eve/self-modification" },
                { name: "experimental/self-modification", meta: { eve: { hidden: true } } },
              ],
            }),
          ),
      ),
    );
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "https://eve.dev/r/registry.json",
          name: "eve/self-modification",
          addCommandArgument: "https://eve.dev/r/eve/self-modification.json",
        },
        {
          registry: "https://eve.dev/r/registry.json",
          name: "experimental/self-modification",
          addCommandArgument: "https://eve.dev/r/experimental/self-modification.json",
        },
      ],
      pagination: { total: 2, offset: 0, limit: 2, hasMore: false },
    });

    await expect(browseRegistryCatalog("/project")).resolves.toMatchObject({
      items: [{ name: "eve/self-modification" }],
      total: 1,
    });
  });

  it("lists the official registry without configured namespaces", async () => {
    const logger = createLogger();
    readFile.mockResolvedValue(JSON.stringify({ name: "project" }));
    searchRegistries.mockResolvedValue({
      items: [],
      pagination: { total: 0, offset: 0, limit: 0, hasMore: false },
    });

    await runRegistryListCommand(logger, "/project");

    expect(searchRegistries).toHaveBeenCalledWith(["https://eve.dev/r/registry.json"], {
      config: { registries: { "@skills": "https://www.skills.sh/r/{name}?agent=eve" } },
      limit: 500,
      query: undefined,
    });
    expect(logger.logs).toEqual(["No registry items found."]);
  });

  it("emits list results as JSON", async () => {
    const logger = createLogger();
    const result = {
      items: [{ registry: "https://eve.dev/r/registry.json", name: "extension/browser" }],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    };
    searchRegistries.mockResolvedValue(result);

    await runRegistryListCommand(logger, "/project", undefined, { json: true });

    expect(logger.logs).toEqual([
      JSON.stringify(
        {
          ...result,
          pagination: { hasMore: false, limit: 500, offset: 0, total: 1 },
        },
        null,
        2,
      ),
    ]);
  });

  it("preserves explicit registry URLs in list output", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "https://example.com/r/registry.json",
          name: "search",
          addCommandArgument: "https://example.com/r/search.json",
          description: "External search tools",
        },
      ],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    });

    await runRegistryListCommand(logger, "/project", "https://example.com/r/registry.json");

    expect(logger.logs).toEqual([
      [
        "https://example.com/r/registry.json (1 result)",
        "  search",
        "    https://example.com/r/search.json",
        "    External search tools",
      ].join("\n"),
    ]);
  });

  it("segments search results by source and shows each source's available results", async () => {
    const logger = createLogger();
    searchRegistries.mockImplementation(async ([source]: string[]) => {
      if (source === "https://eve.dev/r/registry.json") {
        return {
          items: [
            {
              registry: source,
              name: "extension/agent-browser",
              addCommandArgument: "https://eve.dev/r/extension/agent-browser.json",
              description: "Browser automation",
            },
          ],
          pagination: { total: 1, offset: 0, limit: 10, hasMore: false },
        };
      }
      if (source === "@skills") {
        return {
          items: [
            {
              registry: source,
              name: "browser",
              addCommandArgument: "@skills/example/browser",
              description: "Browser skills",
            },
          ],
          pagination: { total: 200, offset: 0, limit: 10, hasMore: true },
        };
      }
      return {
        items: [
          {
            registry: source!,
            name: "browser",
            addCommandArgument: "@acme/browser",
            description: "Browser tools",
          },
        ],
        pagination: { total: 1, offset: 0, limit: 10, hasMore: false },
      };
    });

    await runRegistrySearchCommand(logger, "/project", "browser");

    expect(searchRegistries).toHaveBeenCalledWith(["https://eve.dev/r/registry.json"], {
      config: {
        registries: {
          "@skills": "https://www.skills.sh/r/{name}?agent=eve",
          "@acme": "https://example.com/r/{name}.json",
        },
      },
      limit: 10,
      query: "browser",
    });
    expect(searchRegistries).toHaveBeenCalledWith(
      ["@skills"],
      expect.objectContaining({ limit: 10 }),
    );
    expect(searchRegistries).toHaveBeenCalledWith(
      ["@acme"],
      expect.objectContaining({ limit: 10 }),
    );
    expect(logger.logs).toEqual([
      [
        "eve (1 result)",
        "  agent-browser",
        "    extension/agent-browser",
        "    Browser automation",
        "skills.sh (showing 1 of 200 results)",
        "  browser",
        "    @skills/example/browser",
        "    Browser skills",
        "@acme (1 result)",
        "  browser",
        "    @acme/browser",
        "    Browser tools",
      ].join("\n"),
    ]);
  });

  it("limits search results and reports the total match count", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: Array.from({ length: 5 }, (_, index) => ({
        registry: "@acme",
        name: `result-${index + 1}`,
        addCommandArgument: `@acme/result-${index + 1}`,
      })),
      pagination: { total: 21, offset: 0, limit: 5, hasMore: true },
    });

    await runRegistrySearchCommand(logger, "/project", "web", undefined, { limit: 5 });

    expect(searchRegistries).toHaveBeenCalledWith(
      ["https://eve.dev/r/registry.json"],
      expect.objectContaining({ limit: 5, query: "web" }),
    );
    expect(logger.logs[0]).toMatch(/^@acme \(showing 5 of 21 results\)/);
  });

  it("puts descriptions below long addresses instead of creating a narrow second column", async () => {
    const logger = createLogger();
    const columnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { configurable: true, value: 120 });
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "@skills",
          name: "vercel-react-best-practices",
          addCommandArgument:
            "@skills/vercel-labs/agent-skills/vercel-react-best-practices-with-a-long-name",
          description:
            "React and Next.js performance optimization guidelines from Vercel Engineering.",
        },
      ],
      pagination: { total: 200, offset: 0, limit: 10, hasMore: true },
    });

    try {
      await runRegistrySearchCommand(logger, "/project", "react", "@skills");
    } finally {
      if (columnsDescriptor === undefined) {
        Reflect.deleteProperty(process.stdout, "columns");
      } else {
        Object.defineProperty(process.stdout, "columns", columnsDescriptor);
      }
    }

    expect(logger.logs).toEqual([
      [
        "skills.sh (showing 1 of 200 results)",
        "  vercel-react-best-practices",
        "    @skills/vercel-labs/agent-skills/vercel-react-best-practices-with-a-long-name",
        "    React and Next.js performance optimization guidelines from Vercel Engineering.",
      ].join("\n"),
    ]);
  });

  it("sanitizes and wraps registry descriptions beneath their addresses", async () => {
    const logger = createLogger();
    const columnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { configurable: true, value: 40 });
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "@acme",
          name: "browser",
          addCommandArgument: "@acme/browser",
          description:
            "A long registry description that wraps cleanly\n beneath its \u001B]0;spoofed\u0007address.",
        },
      ],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    });

    try {
      await runRegistrySearchCommand(logger, "/project", "browser\u001B]0;spoofed\u0007");
    } finally {
      if (columnsDescriptor === undefined) {
        Reflect.deleteProperty(process.stdout, "columns");
      } else {
        Object.defineProperty(process.stdout, "columns", columnsDescriptor);
      }
    }

    expect(logger.logs).toEqual([
      [
        "@acme (1 result)",
        "  browser",
        "    @acme/browser",
        "    A long registry description that",
        "    wraps cleanly beneath its address.",
      ].join("\n"),
    ]);
    expect(logger.logs[0]).not.toContain("spoofed");
    expect(logger.logs[0]).not.toContain("\u001B");
  });

  it("shows a concise first sentence and fixes escaped quotes", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "@acme",
          name: "resources",
          addCommandArgument: "@acme/resources",
          description:
            'Use when asked to \\"list resources\\". WHEN: inventory, tags, subscriptions, resource groups, virtual machines, websites, storage accounts.',
        },
      ],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    });

    await runRegistrySearchCommand(logger, "/project", "resources");

    expect(logger.logs).toEqual([
      [
        "@acme (1 result)",
        "  resources",
        "    @acme/resources",
        '    Use when asked to "list resources".',
      ].join("\n"),
    ]);
  });

  it("names the active filter in an empty search result", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: [],
      pagination: { total: 0, offset: 0, limit: 10, hasMore: false },
    });

    await runRegistrySearchCommand(logger, "/project", "missing");

    expect(logger.logs).toEqual(['No registry items match "missing".']);
  });

  it("includes official implementation and docs metadata in search JSON", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: [
        {
          registry: "https://eve.dev/r/registry.json",
          name: "channel/photon-imessage",
          addCommandArgument: "https://eve.dev/r/channel/photon-imessage.json",
        },
      ],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  name: "channel/photon-imessage",
                  meta: {
                    eve: {
                      docs: "/docs/channels/photon",
                      implementation: "native",
                    },
                  },
                },
              ],
            }),
          ),
      ),
    );

    await runRegistrySearchCommand(logger, "/project", "imessage", undefined, { json: true });

    expect(JSON.parse(logger.logs[0]!).items[0]).toMatchObject({
      name: "channel/photon-imessage",
      docs: "/docs/channels/photon",
      implementation: "native",
    });
  });

  it("emits search results as JSON", async () => {
    const logger = createLogger();
    const result = {
      items: [{ registry: "@acme", name: "browser", addCommandArgument: "@acme/browser" }],
      pagination: { total: 1, offset: 0, limit: 1, hasMore: false },
    };
    searchRegistries.mockResolvedValue(result);

    await runRegistrySearchCommand(logger, "/project", "browser", undefined, { json: true });

    expect(logger.logs).toEqual([
      JSON.stringify(
        {
          ...result,
          pagination: { hasMore: false, limit: 10, offset: 0, total: 1 },
        },
        null,
        2,
      ),
    ]);
  });

  it("emits JSON when every registry search fails", async () => {
    const logger = createLogger();
    const result = {
      items: [],
      errors: [{ registry: "https://eve.dev/r/registry.json", message: "eve unavailable" }],
      pagination: { total: 0, offset: 0, limit: 0, hasMore: false },
    };
    searchRegistries.mockResolvedValue(result);

    await runRegistryListCommand(logger, "/project", undefined, { json: true });

    expect(logger.logs).toEqual([
      JSON.stringify(
        {
          items: [],
          pagination: { hasMore: false, limit: 500, offset: 0, total: 0 },
          errors: result.errors,
        },
        null,
        2,
      ),
    ]);
    expect(logger.errors).toEqual(["https://eve.dev/r/registry.json: eve unavailable"]);
    expect(process.exitCode).toBe(1);
  });

  it("reports total registry failure without describing it as an empty result", async () => {
    const logger = createLogger();
    searchRegistries.mockResolvedValue({
      items: [],
      errors: [
        { registry: "https://eve.dev/r/registry.json", message: "eve unavailable" },
        { registry: "@acme", message: "acme unavailable" },
      ],
      pagination: { total: 0, offset: 0, limit: 0, hasMore: false },
    });

    await runRegistrySearchCommand(logger, "/project", "browser");

    expect(logger.logs).toEqual([]);
    expect(logger.errors).toEqual([
      "https://eve.dev/r/registry.json: eve unavailable",
      "@acme: acme unavailable",
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("prints a planning-oriented registry item view", async () => {
    const logger = createLogger();
    getRegistryItems.mockResolvedValue([
      {
        title: "Photon iMessage",
        description: "Connect an eve agent to iMessage through Photon.",
        dependencies: ["@vercel/connect@>=0.5.0"],
        files: [{ target: "agent/channels/photon.ts" }],
        meta: {
          eve: {
            docs: "/docs/channels/photon",
            implementation: "native",
            setup: { package: "eve", bin: "eve", args: ["integration", "setup", "photon"] },
          },
        },
      },
    ]);

    await runRegistryViewCommand(logger, "/project", "channel/photon-imessage");

    expect(logger.logs[0]).toContain("Photon iMessage\nchannel/photon-imessage");
    expect(logger.logs[0]).toContain("Implementation  First-class eve channel");
    expect(logger.logs[0]).toContain("Documentation   https://eve.dev/docs/channels/photon");
  });

  it("prints the raw registry item with --json", async () => {
    const logger = createLogger();
    const item = { name: "browser", type: "registry:item" };
    getRegistryItems.mockResolvedValue([item]);

    await runRegistryViewCommand(logger, "/project", "extension/browser", { json: true });

    expect(logger.logs).toEqual([JSON.stringify(item, null, 2)]);
  });
});
