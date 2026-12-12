import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MockScreen, MockUserInput } from "#testing/tui/mock-terminal.js";
import { TerminalRenderer } from "#cli/dev/tui/terminal-renderer.js";
import { EveTUIRunner } from "#cli/dev/tui/runner.js";
import { createDevBootProgressReporter } from "#cli/dev/boot-progress.js";
import { startCliLiveRow } from "#cli/ui/live-row.js";
import * as liveRow from "#cli/ui/live-row.js";
import { Client } from "#client/index.js";
import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#hosts/local/dev-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestAgentInfoResult } from "#testing/channel-fixtures/agent-info-fixture.js";
import { textStreamResult } from "#testing/approval-resume.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { stripAnsi } from "#shared/terminal-text.js";
import {
  packageInstallResult,
  packageProcessResult,
} from "#testing/process-cli/package-process.js";
import { detectPackageManager } from "#setup/package-manager.js";
import {
  addAgentToProject,
  type AddAgentToProjectOptions,
} from "#setup/scaffold/create/add-to-project.js";
import {
  ensureChannel,
  scaffoldBaseProject,
  type EnsureChannelOptions,
  type ScaffoldBaseProjectOptions,
} from "#setup/scaffold/index.js";
import { pathExists } from "#setup/path-exists.js";
import { WizardCancelledError } from "#setup/step.js";

import type { GitInitialization, GitInitResult } from "./init-git.js";
import type { InitCarriedInput, InitOnboarding } from "./init-onboarding.js";
import {
  EVE_INIT_PACKAGE_SPEC_ENV,
  runInitCommand,
  type InitCliLogger,
  type InitCommandDependencies,
} from "./init.js";

const DEFAULT_AGENT_MODEL_ID = "openai/gpt-6-luna-fast";

const BASE_VERSIONS = {
  aiPackageVersion: "7.0.0",
  connectPackageVersion: "0.2.2",
  evePackage: { version: "0.6.0", nodeEngine: ">=24" },
  typescriptPackageVersion: "7.0.2",
  zodPackageVersion: "4.0.0",
} as const;

const WEB_VERSIONS = {
  ...BASE_VERSIONS,
  nextPackageVersion: "16.0.0",
  reactDomPackageVersion: "19.0.0",
  reactPackageVersion: "19.0.0",
  streamdownPackageVersion: "2.0.0",
  typesReactDomPackageVersion: "19.0.0",
  typesReactPackageVersion: "19.0.0",
} as const;

function logger(): InitCliLogger & { messages: string[]; errors: string[] } {
  const messages: string[] = [];
  const errors: string[] = [];
  return {
    messages,
    errors,
    log: (message) => messages.push(message),
    error: (message) => errors.push(message),
  };
}

function dependencies(
  gitResult: GitInitResult = { kind: "initialized" },
): InitCommandDependencies & {
  detectInvokingPackageManager: ReturnType<
    typeof vi.fn<InitCommandDependencies["detectInvokingPackageManager"]>
  >;
  isCodingAgentLaunch: ReturnType<typeof vi.fn<InitCommandDependencies["isCodingAgentLaunch"]>>;
  now: ReturnType<typeof vi.fn<InitCommandDependencies["now"]>>;
  runPackageManagerInstall: ReturnType<
    typeof vi.fn<InitCommandDependencies["runPackageManagerInstall"]>
  >;
  spawnPackageManager: ReturnType<typeof vi.fn<InitCommandDependencies["spawnPackageManager"]>>;
  startGitInitialization: ReturnType<
    typeof vi.fn<InitCommandDependencies["startGitInitialization"]>
  >;
  startInitOnboarding: ReturnType<typeof vi.fn<InitCommandDependencies["startInitOnboarding"]>>;
  validateModelSlug: ReturnType<typeof vi.fn<InitCommandDependencies["validateModelSlug"]>>;
} {
  return {
    addAgentToProject: (options: AddAgentToProjectOptions) => {
      const merged = { ...BASE_VERSIONS, ...options };
      if (options.evePackage === undefined) {
        merged.evePackage = BASE_VERSIONS.evePackage;
      }
      return addAgentToProject(merged);
    },
    detectInvokingPackageManager: vi.fn(() => undefined),
    isCodingAgentLaunch: vi.fn(async () => false),
    now: vi.fn(() => 0),
    detectPackageManager,
    scaffoldBaseProject: (options: ScaffoldBaseProjectOptions) => {
      const merged = { ...BASE_VERSIONS, ...options };
      if (options.evePackage === undefined) {
        merged.evePackage = BASE_VERSIONS.evePackage;
      }
      return scaffoldBaseProject(merged);
    },
    ensureChannel: (options: EnsureChannelOptions) =>
      ensureChannel({
        ...options,
        webPackageVersions: { ...WEB_VERSIONS, ...options.webPackageVersions },
      }),
    runPackageManagerInstall: vi.fn(async () => packageInstallResult()),
    hasInteractiveTerminal: () => true,
    spawnPackageManager: vi.fn(async () => packageProcessResult()),
    startGitInitialization: vi.fn(() => ({
      commit: async () => gitResult,
      settled: async () => undefined,
    })),
    startInitOnboarding: vi.fn(async () => fakeOnboarding()),
    validateModelSlug: vi.fn(async () => null),
  };
}

function fakeOnboarding(
  overrides: Partial<{
    cancelled: boolean;
    carriedInput: InitCarriedInput;
    interrupted: AbortSignal;
  }> = {},
): InitOnboarding & {
  close: ReturnType<typeof vi.fn<InitOnboarding["close"]>>;
  setInstalling: ReturnType<typeof vi.fn<InitOnboarding["setInstalling"]>>;
} {
  return {
    finished: Promise.resolve({ cancelled: overrides.cancelled === true }),
    interrupted: overrides.interrupted ?? new AbortController().signal,
    setInstalling: vi.fn<InitOnboarding["setInstalling"]>(),
    close: vi.fn<InitOnboarding["close"]>(async () => overrides.carriedInput ?? {}),
  };
}

async function handedOffRows(deps: ReturnType<typeof dependencies>): Promise<string[]> {
  const onboarding = await deps.startInitOnboarding.mock.results[0]?.value;
  const close = onboarding?.close as ReturnType<typeof fakeOnboarding>["close"] | undefined;
  return (close?.mock.calls[0]?.[0]?.rows ?? []).map(stripAnsi);
}

async function createHostProject(
  parentDirectory: string,
  packageJson: Record<string, unknown> = { name: "host-app" },
): Promise<string> {
  const projectRoot = join(parentDirectory, "host-app");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    join(projectRoot, "package.json"),
    `${JSON.stringify(packageJson, null, 2)}\n`,
    "utf8",
  );
  await writeFile(join(projectRoot, "pnpm-lock.yaml"), "lockfileVersion: 9.0\n", "utf8");
  return projectRoot;
}

async function withinDeadline<T>(work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 5_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function drainPendingTasks(turns = 3): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("runInitCommand", () => {
  it.each(["install-failure", "cancelled", "startup-failure"] as const)(
    "clears progress before ending init on %s",
    async (outcome) => {
      vi.stubEnv("CI", "");
      vi.stubEnv("TERM", "xterm-256color");
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-interrupted-"));
      const screen = new MockScreen({ columns: 80, rows: 10 });
      const startRow = startCliLiveRow;
      vi.spyOn(liveRow, "startCliLiveRow").mockImplementation((log, options) =>
        startRow(log, { ...options, output: screen }),
      );
      const output = logger();
      const deps = dependencies();
      deps.startInitOnboarding.mockRejectedValue(new Error("terminal UI unavailable"));
      deps.runPackageManagerInstall.mockImplementation(async (_kind, _path, options) => {
        expect(screen.snapshot()).toContain("Installing dependencies");
        if (outcome === "cancelled") throw new WizardCancelledError();
        if (outcome === "install-failure") {
          options?.onOutput?.({ stream: "stderr", text: "npm error registry unavailable" });
          return packageInstallResult(1);
        }
        return packageInstallResult();
      });
      deps.spawnPackageManager.mockImplementation(async () => {
        expect(screen.snapshot()).toBe("");
        return packageProcessResult(1);
      });
      const run = runInitCommand(output, parentDirectory, "agent", {}, deps);
      if (outcome === "cancelled") await expect(run).resolves.toBeUndefined();
      else
        await expect(run).rejects.toThrow(
          outcome === "install-failure"
            ? "Failed to install dependencies"
            : "Development server exited unsuccessfully",
        );
      expect(screen.snapshot()).toBe("");
      if (outcome === "install-failure")
        expect(output.errors).toContain("npm error registry unavailable");
      if (outcome !== "startup-failure") expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "hands init through model connection to first chat (connected=%s)",
    async (connected) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-chat-"));
      const output = logger();
      const deps = dependencies();
      deps.startInitOnboarding.mockRejectedValue(new Error("terminal UI unavailable"));
      const screen = new MockScreen({ columns: 100, rows: 30 });
      const input = new MockUserInput();
      const renderer = new TerminalRenderer({
        input,
        output: screen,
        captureForeignOutput: false,
        unicode: true,
      });
      const client = new Client({ baseUrl: "http://eve-test.invalid" });
      const baseInfo = createTestAgentInfoResult();
      const info = {
        ...baseInfo,
        agent: {
          ...baseInfo.agent,
          model: {
            id: "openai/test-model",
            routing: { kind: "gateway" as const, target: "openai" },
            endpoint: connected
              ? {
                  kind: "gateway" as const,
                  connected: true as const,
                  credential: "api-key" as const,
                }
              : { kind: "gateway" as const, connected: false as const },
          },
        },
      };
      vi.spyOn(client, "info").mockResolvedValue(info);
      let modelTurns = 0;
      const agent = await createAgent({
        defaultTools: false,
        model: markMockModel(
          new MockLanguageModelV4({
            doStream: async () => {
              modelTurns++;
              return textStreamResult("Hello Alice, your agent is ready.");
            },
          }),
        ),
        name: "init-agent",
        sandbox: JustBashSandbox.environment(),
      });
      const stop = new AbortController();
      const stopped = Promise.withResolvers<NodeJS.Signals | undefined>();
      const lifecycle = {
        signal: stop.signal,
        stopped: stopped.promise,
        requestStop: () => {
          stop.abort();
          stopped.resolve(undefined);
        },
        dispose: () => {
          stop.abort();
          stopped.resolve(undefined);
        },
      };
      const handle = vi.fn(async () => {
        if (!connected && !stop.signal.aborted) {
          const provider = await renderer.setupFlow.readSelect({
            kind: "single",
            message: "Connect a model",
            options: [{ label: "Test connection", value: "test" }],
          });
          expect(provider).toEqual(["test"]);
        }
        return { message: connected ? "Using existing connection." : "Model connected." };
      });
      const readInput = vi.spyOn(renderer, "readInput");
      deps.spawnPackageManager.mockImplementation(async (_manager, projectPath, args) => {
        expect(args).toContain("--onboard");
        if (stop.signal.aborted) return packageProcessResult();
        const progress = startCliLiveRow(output, { output: screen, elapsed: true });
        const report = createDevBootProgressReporter(progress);
        report({ type: "phase-started", phase: "compiling internal artifacts" });
        const runner = new EveTUIRunner({
          client,
          createSession: () => createSession(agent),
          renderer,
          appRoot: projectPath,
          serverUrl: "http://eve-test.invalid",
          onboard: true,
          bootDetections: [],
          onBootProgress: report,
          detectProjectIdentity: async () => undefined,
          getVercelAuthStatus: async () => "authenticated",
          lifecycle,
          promptCommandHandler: { handle },
        });
        await runner.run();
        return packageProcessResult();
      });

      const run = runInitCommand(output, parentDirectory, "agent", {}, deps);
      void run.catch(() => {});
      try {
        if (!connected) {
          await screen.waitForText("Connect a model", 10_000);
          expect(screen.snapshot()).not.toContain("Starting your agent");
          input.enter();
        }
        await vi.waitFor(() => expect(readInput).toHaveBeenCalled(), { timeout: 10_000 });
        expect(screen.snapshot()).not.toContain("/login");
        expect(screen.rawOutput()).not.toContain("Using existing connection.");
        expect(screen.rawOutput()).not.toContain("Model connected.");
        input.type("Hello, I'm Alice.");
        input.enter();
        await screen.waitForText("Hello Alice, your agent is ready.", 10_000);
        await screen.waitForIdlePrompt(10_000);
        await vi.waitFor(() => expect(readInput.mock.calls.length).toBeGreaterThanOrEqual(2), {
          timeout: 10_000,
        });
        expect(output.messages.join("\n")).not.toContain("☰eve");
        expect(stripAnsi(screen.rawOutput())).toContain("☰eve v");
        input.type("/exit");
        input.enter();
        await withinDeadline(run, "eve dev did not exit after /exit reached the armed composer");
        expect(modelTurns).toBe(1);
        expect(handle).toHaveBeenCalledOnce();
        expect(screen.snapshot()).not.toContain("Starting your agent");
        expect(screen.rawOutput()).not.toContain("compiling internal artifacts");
        expect(screen.rawOutput()).not.toContain("\u001B[3J");
        expect(output.messages.join("\n")).not.toContain("$ eve dev");
      } finally {
        lifecycle.requestStop();
        renderer.requestInterrupt();
        await withinDeadline(
          run.catch(() => undefined),
          "eve dev did not settle after the test stopped it",
        ).catch(() => undefined);
      }
    },
    60_000,
  );

  it.each([
    { interactive: true, agent: false, nonInteractive: false },
    { interactive: false, agent: false, nonInteractive: false },
    { interactive: true, agent: true, nonInteractive: false },
    { interactive: true, agent: false, nonInteractive: true },
  ])(
    "keeps init inline with the shell command (%j)",
    async ({ interactive, agent, nonInteractive }) => {
      vi.stubEnv("CI", "");
      vi.stubEnv("TERM", "xterm-256color");
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-inline-"));
      const screen = new MockScreen({ columns: 100, rows: 30 });
      const properties = ["isTTY", "rows", "columns"] as const;
      const original = properties.map((key) =>
        Object.getOwnPropertyDescriptor(process.stdout, key),
      );
      for (const key of properties) {
        Object.defineProperty(process.stdout, key, { configurable: true, value: screen[key] });
      }
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => screen.write(String(chunk)));
      const output = logger();
      output.log = (message) => {
        screen.write(`${message}\n`);
      };
      const deps = { ...dependencies(), hasInteractiveTerminal: () => interactive };
      deps.isCodingAgentLaunch.mockResolvedValue(agent);
      const shellOutput = "$ pnpm dlx eve init agent\nProgress: resolved 47, added 33, done\n";
      screen.write(shellOutput);
      try {
        await runInitCommand(output, parentDirectory, "agent", { nonInteractive }, deps);
        const transcript = stripAnsi(screen.snapshot());
        const startsDevelopment = interactive && !agent && !nonInteractive;
        expect(transcript.startsWith(shellOutput)).toBe(true);
        expect(transcript).not.toContain("\n\n\n");
        expect(screen.rawOutput()).not.toContain("\u001B[H");
        expect(screen.rawOutput()).not.toContain("\u001B[2J");
        expect(screen.rawOutput()).not.toContain("\u001B[3J");
        expect(transcript.match(/☰eve v/gu) ?? []).toHaveLength(startsDevelopment ? 0 : 1);
        expect(deps.spawnPackageManager).toHaveBeenCalledTimes(startsDevelopment ? 1 : 0);
        expect(deps.startInitOnboarding).toHaveBeenCalledTimes(startsDevelopment ? 1 : 0);
      } finally {
        for (const [index, key] of properties.entries()) {
          const descriptor = original[index];
          if (descriptor === undefined) Reflect.deleteProperty(process.stdout, key);
          else Object.defineProperty(process.stdout, key, descriptor);
        }
      }
    },
  );

  it("returns after scaffolding without opening the TUI in a noninteractive terminal", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-headless-"));
    const deps = { ...dependencies(), hasInteractiveTerminal: () => false };
    await runInitCommand(logger(), parentDirectory, "agent", {}, deps);
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    expect(deps.runPackageManagerInstall).toHaveBeenCalled();
  });

  it("scaffolds without starting development when non-interactive", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-non-interactive-"));
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, parentDirectory, "agent", { nonInteractive: true }, deps);

    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    expect(output.messages.join("\n")).toContain("pnpm exec eve dev --no-ui");
  });

  it("creates an agent workspace from comma-separated names", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-agents-"));
    const output = logger();
    const deps = dependencies();

    await runInitCommand(
      output,
      parentDirectory,
      "operations",
      {
        agents: ["foreman", "researcher"],
      },
      deps,
    );

    const projectRoot = join(parentDirectory, "operations");
    for (const name of ["foreman", "researcher"]) {
      const source = await readFile(join(projectRoot, "agents", name, "agent", "agent.ts"), "utf8");
      expect(source).toContain('model: "openai/gpt-6-luna-fast"');
      expect(source).toContain('reasoning: "high"');
    }
    await expect(pathExists(join(projectRoot, "agent"))).resolves.toBe(false);
    await expect(readFile(join(projectRoot, "tsconfig.json"), "utf8")).resolves.toContain(
      '"agents/**/*.ts"',
    );
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectRoot, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
      "--onboarded",
    ]);
  });

  it.each([
    { options: {}, model: "openai/gpt-6-luna-fast", reasoning: "high" },
    {
      options: { model: "anthropic/claude-sonnet-5" },
      model: "anthropic/claude-sonnet-5",
      reasoning: undefined,
    },
    { options: { reasoning: "low" as const }, model: "openai/gpt-6-luna-fast", reasoning: "low" },
    {
      options: { reasoning: "provider-default" as const },
      model: "openai/gpt-6-luna-fast",
      reasoning: undefined,
    },
    {
      options: { nonInteractive: true },
      model: "openai/gpt-6-luna-fast",
      reasoning: "high",
    },
  ])(
    "adds only agent files to an existing workspace with $options",
    async ({ options, model, reasoning }) => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-workspace-agent-"));
      await mkdir(join(workspaceRoot, "agents", "support", "agent"), { recursive: true });
      await writeFile(
        join(workspaceRoot, "package.json"),
        '{"name":"workspace","dependencies":{"eve":"*"}}\n',
      );
      const beforePackageJson = await readFile(join(workspaceRoot, "package.json"), "utf8");
      const output = logger();
      const deps = dependencies();

      const existingConfigPath = join(workspaceRoot, "agents", "support", "agent", "agent.ts");
      const existingConfig = 'export default { model: "openai/gpt-5.5", reasoning: "low" };\n';
      await writeFile(existingConfigPath, existingConfig);

      await runInitCommand(output, workspaceRoot, "billing", options, deps);

      const agentSource = await readFile(
        join(workspaceRoot, "agents", "billing", "agent", "agent.ts"),
        "utf8",
      );
      expect(agentSource).toContain(`model: "${model}"`);
      if (reasoning === undefined) expect(agentSource).not.toContain("reasoning:");
      else expect(agentSource).toContain(`reasoning: "${reasoning}"`);
      await expect(readFile(existingConfigPath, "utf8")).resolves.toBe(existingConfig);
      await expect(readFile(join(workspaceRoot, "package.json"), "utf8")).resolves.toBe(
        beforePackageJson,
      );
      expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
      expect(deps.startGitInitialization).not.toHaveBeenCalled();
      expect(deps.spawnPackageManager).not.toHaveBeenCalled();
      const transcript = stripAnsi(output.messages.join("\n"));
      expect(transcript.match(/☰eve v/gu)).toHaveLength(1);
      expect(transcript.indexOf("☰eve v")).toBeLessThan(transcript.indexOf("✓ Added agent"));
    },
  );

  it("reports a target conflict when a workspace agent already exists", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-workspace-conflict-"));
    await mkdir(join(workspaceRoot, "agents", "support", "agent"), { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      '{"name":"workspace","dependencies":{"eve":"*"}}\n',
    );
    const output = logger();
    const deps = dependencies();
    const terminalEvents: Array<{ failureCode?: string; result: string; step: string }> = [];

    await expect(
      runInitCommand(
        output,
        workspaceRoot,
        "support",
        {},
        deps,
        undefined,
        (step, result, failureCode) => {
          terminalEvents.push({ failureCode, result, step });
        },
      ),
    ).rejects.toThrow('Cannot create agent "support"');

    expect(terminalEvents).toEqual([
      { step: "resolve_target", result: "error", failureCode: "target_conflict" },
    ]);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it("does not add a root agent when a path target is an eve workspace", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-workspace-path-parent-"));
    const workspaceRoot = join(parentDirectory, "workspace");
    await mkdir(join(workspaceRoot, "agents", "support", "agent"), { recursive: true });
    await writeFile(join(workspaceRoot, "agents", "support", "agent", "agent.ts"), "export {};\n");
    await writeFile(
      join(workspaceRoot, "package.json"),
      '{"name":"workspace","dependencies":{"eve":"*"}}\n',
    );
    const output = logger();
    const deps = dependencies();

    await expect(runInitCommand(output, parentDirectory, "workspace", {}, deps)).rejects.toThrow(
      "An eve project already exists",
    );

    await expect(pathExists(join(workspaceRoot, "agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it("creates the base agent with the runtime default model and invoking eve dependency", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-base-"));
    const output = logger();
    const deps = dependencies();
    deps.now
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(467)
      .mockReturnValueOnce(467)
      .mockReturnValueOnce(13_667)
      .mockReturnValueOnce(13_800);

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    const projectPath = join(parentDirectory, "my-agent");
    const agentSource = await readFile(join(projectPath, "agent/agent.ts"), "utf8");
    expect(agentSource).toContain('model: "openai/gpt-6-luna-fast"');
    expect(agentSource).toContain('reasoning: "high"');
    const manifest = await readFile(join(projectPath, "package.json"), "utf8");
    expect(manifest).toContain('"eve": "^0.6.0"');
    const packageJson: unknown = JSON.parse(manifest);
    expect(packageJson).not.toHaveProperty("overrides");
    expect(packageJson).not.toHaveProperty("resolutions");
    await expect(pathExists(join(projectPath, "app"))).resolves.toBe(false);
    await expect(pathExists(join(projectPath, ".vercel"))).resolves.toBe(false);
    await expect(pathExists(join(projectPath, "vercel.json"))).resolves.toBe(false);
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(true);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.any(Object),
    );
    expect(deps.startGitInitialization).toHaveBeenCalledWith(projectPath);
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectPath, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
      "--onboarded",
    ]);
    const messages = output.messages.map(stripAnsi);
    expect(messages).toEqual(["", "Creating agent..."]);
    await expect(handedOffRows(deps)).resolves.toEqual([
      `✓ Created an eve agent in ${projectPath} in 13.8s`,
      "",
    ]);
    expect(messages.join("\n")).not.toContain("$ eve dev");
    expect(output.messages.join("\n")).not.toContain("Instructions ");
  });

  it("creates a new agent with model settings selected by init options", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-model-"));
    const output = logger();
    const deps = dependencies();
    deps.isCodingAgentLaunch.mockResolvedValue(true);

    await runInitCommand(
      output,
      parentDirectory,
      "my-agent",
      { model: "openai/gpt-5.5", reasoning: "high" },
      deps,
    );

    const projectPath = join(parentDirectory, "my-agent");
    const agentSource = await readFile(join(projectPath, "agent/agent.ts"), "utf8");
    expect(agentSource).toContain('model: "openai/gpt-5.5"');
    const messages = stripAnsi(output.messages.join("\n"));
    expect(messages).toContain("✓ Model openai/gpt-5.5");
    expect(messages).not.toContain("openai/gpt-5.5 (eve default)");
    expect(messages).toContain(`✓ Instructions ${join(projectPath, "agent/instructions.md")}`);
    expect(agentSource).toContain('reasoning: "high"');
    expect(deps.validateModelSlug).toHaveBeenCalledWith(
      expect.stringContaining(".eve-init-"),
      "openai/gpt-5.5",
    );
  });

  it.each([
    {
      options: { reasoning: "provider-default" as const },
      model: "openai/gpt-6-luna-fast",
      reasoning: undefined,
    },
    { options: { reasoning: "low" as const }, model: "openai/gpt-6-luna-fast", reasoning: "low" },
    {
      options: { model: "anthropic/claude-sonnet-5" },
      model: "anthropic/claude-sonnet-5",
      reasoning: undefined,
    },
    {
      options: { model: "openai/gpt-6-luna-fast" },
      model: "openai/gpt-6-luna-fast",
      reasoning: undefined,
    },
  ])("preserves explicit init settings $options", async ({ options, model, reasoning }) => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-reasoning-default-"));
    const deps = dependencies();

    await runInitCommand(logger(), parentDirectory, "my-agent", options, deps);

    const agentSource = await readFile(join(parentDirectory, "my-agent", "agent/agent.ts"), "utf8");
    expect(agentSource).toContain(`model: "${model}"`);
    if (reasoning === undefined) expect(agentSource).not.toContain("reasoning:");
    else expect(agentSource).toContain(`reasoning: "${reasoning}"`);
  });

  it("rejects an invalid --model before creating the project", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-model-invalid-"));
    const output = logger();
    const deps = dependencies();
    deps.validateModelSlug.mockResolvedValue("Unknown model.");

    await expect(
      runInitCommand(output, parentDirectory, "my-agent", { model: "unknown/model" }, deps),
    ).rejects.toThrow("Unknown model.");

    await expect(pathExists(join(parentDirectory, "my-agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it("uses an explicit init package spec for fresh project scaffolds", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-package-spec-"));
    const output = logger();
    const deps = dependencies();
    vi.stubEnv(EVE_INIT_PACKAGE_SPEC_ENV, "file:/tmp/eve-0.11.5.tgz");

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    const packageJson = JSON.parse(
      await readFile(join(parentDirectory, "my-agent", "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(packageJson.dependencies.eve).toBe("file:/tmp/eve-0.11.5.tgz");
  });

  it("uses an explicit init package spec when adding to an existing project", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-existing-package-spec-"));
    const projectRoot = await createHostProject(parentDirectory);
    const output = logger();
    const deps = dependencies();
    vi.stubEnv(EVE_INIT_PACKAGE_SPEC_ENV, "file:/tmp/eve-0.11.5.tgz");

    await runInitCommand(output, projectRoot, ".", {}, deps);

    const packageJson = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(packageJson.dependencies.eve).toBe("file:/tmp/eve-0.11.5.tgz");
  });

  it.each([undefined, "."] as const)(
    "adds eve to the current existing project when target is %j",
    async (target) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-existing-current-"));
      const projectRoot = await createHostProject(parentDirectory);
      const output = logger();
      const deps = dependencies();

      await runInitCommand(output, projectRoot, target, {}, deps);

      await expect(pathExists(join(projectRoot, "agent", "agent.ts"))).resolves.toBe(true);
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        "pnpm",
        projectRoot,
        expect.anything(),
      );
      expect(deps.startInitOnboarding).not.toHaveBeenCalled();
    },
  );

  it("adds eve to an existing project addressed by a relative path", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-existing-path-"));
    const projectRoot = await createHostProject(parentDirectory);
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, parentDirectory, "host-app", {}, deps);

    await expect(pathExists(join(projectRoot, "agent", "agent.ts"))).resolves.toBe(true);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectRoot,
      expect.anything(),
    );
  });

  it.each([undefined, ".", "./"] as const)(
    "scaffolds the current empty directory when target is %j",
    async (target) => {
      const projectPath = await mkdtemp(join(tmpdir(), "eve-init-current-"));
      const output = logger();
      const deps = dependencies();

      await runInitCommand(output, projectPath, target, {}, deps);

      expect(await readFile(join(projectPath, "agent/agent.ts"), "utf8")).toContain(
        DEFAULT_AGENT_MODEL_ID,
      );
      expect(JSON.parse(await readFile(join(projectPath, "package.json"), "utf8"))).toMatchObject({
        name: expect.stringMatching(/^eve-init-current-/),
      });
      await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(true);
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        "pnpm",
        projectPath,
        expect.any(Object),
      );
      expect(deps.startGitInitialization).toHaveBeenCalledWith(projectPath);
      expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectPath, [
        "--reporter=silent",
        "exec",
        "eve",
        "dev",
        "--onboarded",
      ]);
      expect((await handedOffRows(deps)).join("\n")).toContain(
        `Created an eve agent in ${projectPath}`,
      );
    },
  );

  it("reports a target conflict for arbitrary non-empty current directories", async () => {
    const projectPath = await mkdtemp(join(tmpdir(), "eve-init-nonempty-"));
    await writeFile(join(projectPath, "notes.md"), "keep me\n", "utf8");
    const output = logger();
    const deps = dependencies();
    const terminalEvents: Array<{ failureCode?: string; result: string; step: string }> = [];

    await expect(
      runInitCommand(output, projectPath, ".", {}, deps, undefined, (step, result, failureCode) => {
        terminalEvents.push({ failureCode, result, step });
      }),
    ).rejects.toThrow("Cannot initialize an agent in the non-empty directory");

    await expect(readFile(join(projectPath, "notes.md"), "utf8")).resolves.toBe("keep me\n");
    await expect(pathExists(join(projectPath, "package.json"))).resolves.toBe(false);
    await expect(pathExists(join(projectPath, "agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
    expect(terminalEvents).toEqual([
      { step: "resolve_target", result: "error", failureCode: "target_conflict" },
    ]);
  });

  it.each([
    ["npm", ["exec", "--", "eve", "dev", "--onboarded"]],
    ["yarn", ["eve", "dev", "--onboarded"]],
    ["bun", ["x", "eve", "dev", "--onboarded"]],
  ] as const)(
    "scaffolds a fresh project owned by the invoking manager %s without package-manager pins",
    async (kind, devArguments) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), `eve-init-agent-${kind}-`));
      const output = logger();
      const deps = dependencies();
      deps.detectInvokingPackageManager.mockReturnValue(kind);

      await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

      const projectPath = join(parentDirectory, "my-agent");
      expect(await readFile(join(projectPath, "agent/agent.ts"), "utf8")).toContain(
        DEFAULT_AGENT_MODEL_ID,
      );
      await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
      const packageJson: unknown = JSON.parse(
        await readFile(join(projectPath, "package.json"), "utf8"),
      );
      expect(packageJson).not.toHaveProperty("overrides");
      expect(packageJson).not.toHaveProperty("resolutions");
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        kind,
        projectPath,
        expect.anything(),
      );
      expect(deps.spawnPackageManager).toHaveBeenCalledWith(kind, projectPath, [...devArguments]);
    },
  );

  it("scaffolds a fresh named project with the ancestor packageManager before npx", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-bun-workspace-"));
    const appsDirectory = join(workspaceRoot, "apps");
    await mkdir(appsDirectory, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, packageManager: "bun@1.2.0" }, null, 2)}\n`,
      "utf8",
    );
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, appsDirectory, "amelie", {}, deps);

    const projectPath = join(appsDirectory, "amelie");
    expect(await readFile(join(projectPath, "agent/agent.ts"), "utf8")).toContain(
      DEFAULT_AGENT_MODEL_ID,
    );
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "bun",
      projectPath,
      expect.anything(),
    );
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("bun", projectPath, [
      "x",
      "eve",
      "dev",
      "--onboarded",
    ]);
  });

  it.each([
    ["npm", "package-lock.json", "bun", ["exec", "--", "eve", "dev", "--onboarded"]],
    ["yarn", "yarn.lock", "npm", ["eve", "dev", "--onboarded"]],
    ["bun", "bun.lock", "npm", ["x", "eve", "dev", "--onboarded"]],
    ["pnpm", "pnpm-lock.yaml", "npm", ["--reporter=silent", "exec", "eve", "dev", "--onboarded"]],
  ] as const)(
    "scaffolds a fresh named project with the ancestor %s lockfile before the launcher",
    async (kind, lockfile, invokingManager, devArguments) => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), `eve-init-${kind}-workspace-`));
      const appsDirectory = join(workspaceRoot, "apps");
      await mkdir(appsDirectory, { recursive: true });
      await writeFile(
        join(workspaceRoot, "package.json"),
        `${JSON.stringify({ private: true }, null, 2)}\n`,
        "utf8",
      );
      await writeFile(join(workspaceRoot, lockfile), "", "utf8");
      const output = logger();
      const deps = dependencies();
      deps.detectInvokingPackageManager.mockReturnValue(invokingManager);

      await runInitCommand(output, appsDirectory, "my-agent", {}, deps);

      const projectPath = join(appsDirectory, "my-agent");
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        kind,
        projectPath,
        expect.anything(),
      );
      expect(deps.spawnPackageManager).toHaveBeenCalledWith(kind, projectPath, [...devArguments]);
      await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(
        kind === "pnpm",
      );
    },
  );

  it("scaffolds a fresh pnpm workspace member without nested workspace policy", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-pnpm-workspace-"));
    const appsDirectory = join(workspaceRoot, "apps");
    await mkdir(appsDirectory, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, engines: { node: "22.x" } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(workspaceRoot, "pnpm-workspace.yaml"),
      "minimumReleaseAgeStrict: false\npackages:\n  - apps/*\n",
      "utf8",
    );
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, appsDirectory, "my-agent", {}, deps);

    const projectPath = join(appsDirectory, "my-agent");
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
    await expect(readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8")).resolves.toBe(
      "minimumReleaseAgeStrict: false\npackages:\n  - apps/*\n\nallowBuilds:\n  esbuild: true\n  sharp: false\n",
    );
    const projectPackageJson = JSON.parse(
      await readFile(join(projectPath, "package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
      engines?: unknown;
      overrides?: unknown;
      resolutions?: unknown;
    };
    expect(projectPackageJson.dependencies.eve).toBe("^0.6.0");
    expect(projectPackageJson.engines).toBeUndefined();
    expect(projectPackageJson.overrides).toBeUndefined();
    expect(projectPackageJson.resolutions).toBeUndefined();
    expect(JSON.parse(await readFile(join(workspaceRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x" },
    });
    const summary = (await handedOffRows(deps)).join("\n");
    expect(summary).toContain(
      `⚠ Updated workspace root configuration at ${join(workspaceRoot, "pnpm-workspace.yaml")}`,
    );
    expect(summary).toContain(
      `⚠ Updated workspace root package.json at ${join(workspaceRoot, "package.json")} (Overrode package.json engines.node from "22.x" to "26.x"`,
    );
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.objectContaining({ skipPeerDependencyResolution: false }),
    );
  });

  it("scaffolds under an unclaimed pnpm workspace directory by adding a package pattern", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-pnpm-unclaimed-workspace-"));
    const agentsDirectory = join(workspaceRoot, "agents");
    await mkdir(agentsDirectory, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, engines: { node: "22.x" } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(workspaceRoot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, agentsDirectory, "my-agent", {}, deps);

    const projectPath = join(agentsDirectory, "my-agent");
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
    await expect(readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8")).resolves.toBe(
      "packages:\n  - apps/*\n  - agents/*\n\nallowBuilds:\n  esbuild: true\n  sharp: false\n",
    );
    const projectPackageJson = JSON.parse(
      await readFile(join(projectPath, "package.json"), "utf8"),
    ) as {
      engines?: unknown;
      overrides?: unknown;
      resolutions?: unknown;
    };
    expect(projectPackageJson.engines).toBeUndefined();
    expect(projectPackageJson.overrides).toBeUndefined();
    expect(projectPackageJson.resolutions).toBeUndefined();
    expect(JSON.parse(await readFile(join(workspaceRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x" },
    });
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.anything(),
    );
  });

  it("adds Web Chat under an unclaimed pnpm workspace directory without nested workspace policy", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-web-pnpm-workspace-"));
    const agentsDirectory = join(workspaceRoot, "agents");
    await mkdir(agentsDirectory, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, engines: { node: "22.x" } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(workspaceRoot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, agentsDirectory, "web-agent", { channelWebNextjs: true }, deps);

    const projectPath = join(agentsDirectory, "web-agent");
    await expect(pathExists(join(projectPath, "app/page.tsx"))).resolves.toBe(true);
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
    await expect(readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8")).resolves.toBe(
      "packages:\n  - apps/*\n  - agents/*\n\nallowBuilds:\n  esbuild: true\n  sharp: false\n",
    );
    const projectPackageJson = JSON.parse(
      await readFile(join(projectPath, "package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
      engines?: unknown;
      overrides?: unknown;
      resolutions?: unknown;
    };
    expect(projectPackageJson.dependencies.eve).toBe("^0.6.0");
    expect(projectPackageJson.dependencies.next).toBe("16.0.0");
    expect(projectPackageJson.engines).toBeUndefined();
    expect(projectPackageJson.overrides).toBeUndefined();
    expect(projectPackageJson.resolutions).toBeUndefined();
    expect(JSON.parse(await readFile(join(workspaceRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x" },
    });
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.anything(),
    );
  });

  it.each([
    ["npm", "package-lock.json", ["exec", "--", "eve", "dev", "--onboarded"]],
    ["yarn", "yarn.lock", ["eve", "dev", "--onboarded"]],
    ["bun", "bun.lock", ["x", "eve", "dev", "--onboarded"]],
  ] as const)(
    "scaffolds a fresh %s workspace member without nested root-only package fields or skipping peer resolution",
    async (kind, lockfile, devArguments) => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), `eve-init-${kind}-workspace-member-`));
      const appsDirectory = join(workspaceRoot, "apps");
      await mkdir(appsDirectory, { recursive: true });
      await writeFile(
        join(workspaceRoot, "package.json"),
        `${JSON.stringify(
          {
            private: true,
            engines: { node: "22.x" },
            workspaces: ["apps/*"],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(join(workspaceRoot, lockfile), "", "utf8");
      const output = logger();
      const deps = dependencies();
      deps.detectInvokingPackageManager.mockReturnValue("npm");

      await runInitCommand(output, appsDirectory, "my-agent", {}, deps);

      const projectPath = join(appsDirectory, "my-agent");
      const projectPackageJson = JSON.parse(
        await readFile(join(projectPath, "package.json"), "utf8"),
      ) as {
        engines?: unknown;
        overrides?: unknown;
        resolutions?: unknown;
      };
      expect(projectPackageJson.engines).toBeUndefined();
      expect(projectPackageJson.overrides).toBeUndefined();
      expect(projectPackageJson.resolutions).toBeUndefined();
      const rootPackageJson = JSON.parse(
        await readFile(join(workspaceRoot, "package.json"), "utf8"),
      ) as {
        engines?: { node?: string };
        overrides?: unknown;
        resolutions?: unknown;
      };
      expect(rootPackageJson.engines?.node).toBe("26.x");
      expect(rootPackageJson.overrides).toBeUndefined();
      expect(rootPackageJson.resolutions).toBeUndefined();
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        kind,
        projectPath,
        expect.objectContaining({ skipPeerDependencyResolution: false }),
      );
      expect(deps.spawnPackageManager).toHaveBeenCalledWith(kind, projectPath, [...devArguments]);
    },
  );

  it("adds Web Chat to an npm-owned fresh scaffold without pnpm configuration or peer resolution", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-agent-web-npm-"));
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, parentDirectory, "web-agent", { channelWebNextjs: true }, deps);

    const projectPath = join(parentDirectory, "web-agent");
    await expect(pathExists(join(projectPath, "app/page.tsx"))).resolves.toBe(true);
    await expect(pathExists(join(projectPath, "pnpm-workspace.yaml"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "npm",
      projectPath,
      expect.objectContaining({ skipPeerDependencyResolution: true }),
    );
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("npm", projectPath, [
      "exec",
      "--",
      "eve",
      "dev",
      "--onboarded",
    ]);
  });

  it("reports a recoverable Git commit failure without failing init", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-git-fail-"));
    const output = logger();
    const deps = dependencies({
      kind: "failed",
      reason: "commit refused",
      repositoryInitialized: true,
      stage: "commit",
    });

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    const projectPath = join(parentDirectory, "my-agent");
    expect((await handedOffRows(deps)).join("\n")).toContain(
      `Git initialization failed during commit: commit refused\nThe eve agent was created successfully. Git repository metadata and staged files were preserved at "${projectPath}"; the initial commit is optional.\n\nTo create it later, configure Git identity and run:\n  git -C ${JSON.stringify(projectPath)} commit -m "Initial commit from eve"`,
    );
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectPath, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
      "--onboarded",
    ]);
  });

  it("adds Web Chat without Vercel configuration and preserves the invoking eve dependency", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-web-"));
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, parentDirectory, "web-agent", { channelWebNextjs: true }, deps);

    const projectPath = join(parentDirectory, "web-agent");
    await expect(pathExists(join(projectPath, "app/page.tsx"))).resolves.toBe(true);
    await expect(pathExists(join(projectPath, "vercel.json"))).resolves.toBe(false);
    expect(await readFile(join(projectPath, "next.config.ts"), "utf8")).toContain(
      "export default withEve(nextConfig);",
    );
    expect(await readFile(join(projectPath, "package.json"), "utf8")).toContain('"eve": "^0.6.0"');
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.anything(),
    );
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectPath, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
      "--onboarded",
    ]);
  });

  it("removes the staged project when Web Chat scaffolding fails", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-web-fail-"));
    const output = logger();
    const deps = dependencies();
    deps.ensureChannel = vi.fn(async () => {
      throw new Error("web scaffold failed");
    });

    await expect(
      runInitCommand(output, parentDirectory, "web-agent", { channelWebNextjs: true }, deps),
    ).rejects.toThrow("web scaffold failed");

    await expect(pathExists(join(parentDirectory, "web-agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
    expect(deps.startGitInitialization).not.toHaveBeenCalled();
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
  });

  it.each(["My Agent"])("rejects invalid target path %j before scaffolding", async (name) => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-name-"));
    const output = logger();
    const deps = dependencies();

    await expect(runInitCommand(output, parentDirectory, name, {}, deps)).rejects.toThrow();

    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
    expect(deps.startGitInitialization).not.toHaveBeenCalled();
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
  });

  it("adds an agent to an existing pnpm project directory", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-"));
    const projectRoot = await createHostProject(parentDirectory, {
      name: "host-app",
      dependencies: { zod: "^3.25.0" },
    });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, projectRoot, ".", {}, deps);

    const agentSource = await readFile(join(projectRoot, "agent/agent.ts"), "utf8");
    expect(agentSource).toContain('model: "openai/gpt-6-luna-fast"');
    expect(agentSource).toContain('reasoning: "high"');
    await expect(pathExists(join(projectRoot, "agent/instructions.md"))).resolves.toBe(true);
    await expect(pathExists(join(projectRoot, "agent/channels/eve.ts"))).resolves.toBe(true);
    expect(JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"))).toMatchObject({
      dependencies: { "@vercel/connect": "0.2.2", ai: "7.0.0", eve: "^0.6.0", zod: "^3.25.0" },
      engines: { node: "26.x" },
    });
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectRoot,
      expect.objectContaining({ skipPeerDependencyResolution: false }),
    );
    expect(deps.startGitInitialization).not.toHaveBeenCalled();
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectRoot, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
    ]);
    const printed = output.messages.join("\n");
    expect(printed).toContain("Added an eve agent to ");
    expect(printed).toContain("Updated existing project:");
    expect(printed).toContain("Created agent/agent.ts");
    expect(printed).toContain("Created agent/instructions.md");
    expect(printed).toContain("Added dependencies: @vercel/connect, ai, eve");
    expect(printed).toContain(`Updated ${join(projectRoot, "package.json")}`);
    expect(printed).toContain(`Updated ${join(projectRoot, "pnpm-workspace.yaml")}`);
    expect(printed).not.toContain("Overrode package.json engines.node");
  });

  it.each([undefined, "low", "provider-default"] as const)(
    "adds an agent to an existing project with explicit model and reasoning %s",
    async (reasoning) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-model-"));
      const projectRoot = await createHostProject(parentDirectory);
      const deps = dependencies();

      await runInitCommand(
        logger(),
        projectRoot,
        ".",
        { model: "openai/gpt-5.5", reasoning },
        deps,
      );

      const agentSource = await readFile(join(projectRoot, "agent/agent.ts"), "utf8");
      expect(agentSource).toContain('model: "openai/gpt-5.5"');
      if (reasoning === "low") expect(agentSource).toContain('reasoning: "low"');
      else expect(agentSource).not.toContain("reasoning:");
      expect(deps.validateModelSlug).toHaveBeenCalledWith(projectRoot, "openai/gpt-5.5");
    },
  );

  it("overrides an incompatible existing node engine declaration and warns for eve init .", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-engine-"));
    const projectRoot = await createHostProject(parentDirectory, {
      name: "host-app",
      engines: { node: ">=22", npm: ">=10" },
    });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, projectRoot, ".", {}, deps);

    expect(JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x", npm: ">=10" },
    });
    expect(output.messages.join("\n")).toContain(
      '⚠ Overrode package.json engines.node from ">=22" to "26.x"',
    );
  });

  it("replaces an open node engine range with the scaffolded major", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-engine-compatible-"));
    const projectRoot = await createHostProject(parentDirectory, {
      name: "host-app",
      engines: { node: ">=24", npm: ">=10" },
    });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, projectRoot, ".", {}, deps);

    expect(JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x", npm: ">=10" },
    });
    expect(output.messages.join("\n")).toContain(
      '⚠ Overrode package.json engines.node from ">=24" to "26.x"',
    );
  });

  it("preserves a preexisting Git-only directory while scaffolding it", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-git-only-"));
    const projectRoot = join(parentDirectory, "host-app");
    await mkdir(join(projectRoot, ".git"), { recursive: true });
    await writeFile(join(projectRoot, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, projectRoot, ".", {}, deps);

    await expect(readdir(projectRoot)).resolves.toContain(".git");
    await expect(readFile(join(projectRoot, ".git/HEAD"), "utf8")).resolves.toBe(
      "ref: refs/heads/main\n",
    );
    await expect(pathExists(join(projectRoot, "agent"))).resolves.toBe(true);
    expect(deps.runPackageManagerInstall).toHaveBeenCalled();
  });

  it("uses a preexisting empty named directory for a fresh project", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-empty-"));
    const projectRoot = join(parentDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, projectRoot, ".", {}, deps);

    await expect(pathExists(join(projectRoot, "agent/agent.ts"))).resolves.toBe(true);
    expect(deps.startGitInitialization).toHaveBeenCalledWith(projectRoot);
  });

  it("creates missing parent directories for a nested fresh target", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-nested-parent-"));
    const projectRoot = join(parentDirectory, "apps", "my-agent");
    const deps = dependencies();

    await runInitCommand(
      logger(),
      parentDirectory,
      "apps/my-agent",
      { nonInteractive: true },
      deps,
    );

    await expect(pathExists(join(projectRoot, "agent/agent.ts"))).resolves.toBe(true);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      expect.any(String),
      projectRoot,
      expect.anything(),
    );
  });

  it("restores a preexisting empty named directory when installation fails", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-empty-fail-"));
    const projectRoot = join(parentDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockResolvedValue(packageInstallResult(1));

    await expect(runInitCommand(output, projectRoot, ".", {}, deps)).rejects.toThrow("restored");

    await expect(readdir(projectRoot)).resolves.toEqual([]);
  });

  it("refuses an invalid host package.json before writing agent files", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-invalid-pkg-"));
    const projectRoot = join(parentDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "package.json"), '{ "name": }\n', "utf8");
    const output = logger();
    const deps = dependencies();

    await expect(runInitCommand(output, projectRoot, ".", {}, deps)).rejects.toThrow(
      "not valid JSON",
    );

    await expect(pathExists(join(projectRoot, "agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["npm", "package-lock.json", ["exec", "--", "eve", "dev"]],
    ["yarn", "yarn.lock", ["eve", "dev"]],
    ["bun", "bun.lock", ["x", "eve", "dev"]],
  ] as const)(
    "drives an existing %s project with its own manager and no pnpm policy",
    async (kind, lockfile, devArguments) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), `eve-init-dir-${kind}-`));
      const projectRoot = join(parentDirectory, "host-app");
      await mkdir(projectRoot, { recursive: true });
      await writeFile(join(projectRoot, "package.json"), '{ "name": "host-app" }\n', "utf8");
      await writeFile(join(projectRoot, lockfile), "", "utf8");
      const output = logger();
      const deps = dependencies();

      await runInitCommand(output, projectRoot, ".", {}, deps);

      expect(await readFile(join(projectRoot, "agent/agent.ts"), "utf8")).toContain(
        DEFAULT_AGENT_MODEL_ID,
      );
      expect(JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"))).toMatchObject({
        dependencies: { eve: "^0.6.0" },
      });
      await expect(pathExists(join(projectRoot, "pnpm-workspace.yaml"))).resolves.toBe(false);
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        kind,
        projectRoot,
        expect.anything(),
      );
      expect(deps.spawnPackageManager).toHaveBeenCalledWith(kind, projectRoot, [...devArguments]);
    },
  );

  it("adds an agent to an existing project with the ancestor package manager", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-existing-workspace-"));
    const appsDirectory = join(workspaceRoot, "apps");
    const projectRoot = join(appsDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, packageManager: "bun@1.2.0" }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(projectRoot, "package.json"), '{ "name": "host-app" }\n', "utf8");
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, projectRoot, ".", {}, deps);

    expect(await readFile(join(projectRoot, "agent/agent.ts"), "utf8")).toContain(
      DEFAULT_AGENT_MODEL_ID,
    );
    await expect(pathExists(join(projectRoot, "pnpm-workspace.yaml"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "bun",
      projectRoot,
      expect.anything(),
    );
    expect(deps.startGitInitialization).not.toHaveBeenCalled();
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("bun", projectRoot, ["x", "eve", "dev"]);
  });

  it("adds an agent to an existing pnpm workspace member without nested root-only policy", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-init-existing-pnpm-workspace-"));
    const appsDirectory = join(workspaceRoot, "apps");
    const projectRoot = join(appsDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ private: true, engines: { node: "22.x" } }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(join(workspaceRoot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    await writeFile(join(projectRoot, "package.json"), '{ "name": "host-app" }\n', "utf8");
    const output = logger();
    const deps = dependencies();
    deps.detectInvokingPackageManager.mockReturnValue("npm");

    await runInitCommand(output, projectRoot, ".", {}, deps);

    expect(await readFile(join(projectRoot, "agent/agent.ts"), "utf8")).toContain(
      DEFAULT_AGENT_MODEL_ID,
    );
    await expect(pathExists(join(projectRoot, "pnpm-workspace.yaml"))).resolves.toBe(false);
    const projectPackageJson = JSON.parse(
      await readFile(join(projectRoot, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string>; engines?: unknown };
    expect(projectPackageJson.dependencies.eve).toBe("^0.6.0");
    expect(projectPackageJson.engines).toBeUndefined();
    expect(JSON.parse(await readFile(join(workspaceRoot, "package.json"), "utf8"))).toMatchObject({
      engines: { node: "26.x" },
    });
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectRoot,
      expect.anything(),
    );
    expect(deps.startGitInitialization).not.toHaveBeenCalled();
  });

  it("reports agent file conflicts before writing anything", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-conflict-"));
    const projectRoot = await createHostProject(parentDirectory);
    await mkdir(join(projectRoot, "agent"), { recursive: true });
    await writeFile(join(projectRoot, "agent/instructions.md"), "existing\n", "utf8");
    const output = logger();
    const deps = dependencies();

    await expect(runInitCommand(output, projectRoot, ".", {}, deps)).rejects.toMatchObject({
      message: `An eve project already exists at "${projectRoot}". Run \`eve dev\` from that directory, or use an existing-project command.`,
    });

    await expect(pathExists(join(projectRoot, "agent/agent.ts"))).resolves.toBe(false);
    expect(await readFile(join(projectRoot, "agent/instructions.md"), "utf8")).toBe("existing\n");
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it("refuses --channel-web-nextjs when targeting an existing project", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dir-web-"));
    const projectRoot = await createHostProject(parentDirectory);
    const output = logger();
    const deps = dependencies();

    await expect(
      runInitCommand(output, projectRoot, ".", { channelWebNextjs: true }, deps),
    ).rejects.toThrow("eve add channel/web");

    await expect(pathExists(join(projectRoot, "agent"))).resolves.toBe(false);
    expect(deps.runPackageManagerInstall).not.toHaveBeenCalled();
  });

  it("scaffolds the current directory for a coding agent that omits the target", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-agent-bare-"));
    const output = logger();
    const deps = dependencies();
    deps.isCodingAgentLaunch.mockResolvedValue(true);

    await runInitCommand(output, parentDirectory, undefined, {}, deps);

    expect(await readFile(join(parentDirectory, "agent/agent.ts"), "utf8")).toContain(
      DEFAULT_AGENT_MODEL_ID,
    );
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      parentDirectory,
      expect.anything(),
    );
    expect(deps.startGitInitialization).toHaveBeenCalledWith(parentDirectory);
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    expect(output.messages.join("\n")).toContain("Created an eve agent in");
  });

  it("scaffolds and initializes Git for a coding agent but does not spawn the dev server", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-agent-named-"));
    const output = logger();
    const deps = dependencies();
    deps.isCodingAgentLaunch.mockResolvedValue(true);

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    const projectPath = join(parentDirectory, "my-agent");
    expect(await readFile(join(projectPath, "agent/agent.ts"), "utf8")).toContain(
      DEFAULT_AGENT_MODEL_ID,
    );
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      projectPath,
      expect.anything(),
    );
    expect(deps.startGitInitialization).toHaveBeenCalledWith(projectPath);
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    const messages = stripAnsi(output.messages.join("\n"));
    expect(messages).toContain(`✓ Model ${DEFAULT_AGENT_MODEL_ID} (eve default)`);
    expect(messages).toContain(`✓ Instructions ${join(projectPath, "agent/instructions.md")}`);
    expect(messages).toContain("pnpm exec eve dev --no-ui");
    expect(messages).not.toContain("--reporter");
  });

  it("derives the agent dev handoff command from the existing project's own manager", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-agent-dir-"));
    const projectRoot = join(parentDirectory, "host-app");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "package.json"), '{ "name": "host-app" }\n', "utf8");
    await writeFile(join(projectRoot, "package-lock.json"), "", "utf8");
    const output = logger();
    const deps = dependencies();
    deps.isCodingAgentLaunch.mockResolvedValue(true);

    await runInitCommand(output, projectRoot, ".", {}, deps);

    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    expect(output.messages.join("\n")).toContain("npm exec -- eve dev");
  });

  it("commits the Git repository only after dependencies install", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-git-order-"));
    const output = logger();
    const deps = dependencies();
    const events: string[] = [];
    deps.startGitInitialization.mockImplementation(() => {
      events.push("git:start");
      return {
        commit: async () => {
          events.push("git:commit");
          return { kind: "initialized" };
        },
        settled: async () => undefined,
      };
    });
    deps.runPackageManagerInstall.mockImplementation(async () => {
      events.push("install");
      return packageInstallResult();
    });

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    expect(events).toEqual(["git:start", "install", "git:commit"]);
  });

  it("stops before the Git commit and dev when dependency installation fails, replaying its output", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-install-fail-"));
    const projectPath = join(parentDirectory, "my-agent");
    const output = logger();
    const deps = dependencies();
    const gitSetup = Promise.withResolvers<void>();
    const waitingForGit = Promise.withResolvers<void>();
    const commit = vi.fn<GitInitialization["commit"]>(async () => ({ kind: "initialized" }));
    const settled = vi.fn<GitInitialization["settled"]>(() => {
      waitingForGit.resolve();
      return gitSetup.promise;
    });
    deps.startGitInitialization.mockImplementation(() => ({ commit, settled }));
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _projectPath, options) => {
      options?.onOutput?.({ stream: "stdout", text: "Packages: +12" });
      options?.onOutput?.({ stream: "stderr", text: "ERR_PNPM_FETCH_404 not found" });
      return packageInstallResult(1);
    });

    const run = runInitCommand(output, parentDirectory, "my-agent", {}, deps);
    const failed = expect(run).rejects.toThrow("Failed to install dependencies");
    try {
      await Promise.race([waitingForGit.promise, run.catch(() => {})]);
      expect(settled).toHaveBeenCalledOnce();
      await drainPendingTasks();
      await expect(pathExists(projectPath)).resolves.toBe(true);
    } finally {
      gitSetup.resolve();
      await failed;
    }

    await expect(pathExists(projectPath)).resolves.toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledOnce();
    expect(output.errors).toEqual(["Packages: +12", "ERR_PNPM_FETCH_404 not found"]);
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
  });

  it("waits for Git setup before rethrowing an unexpected install error", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-install-throw-"));
    const output = logger();
    const deps = dependencies();
    const events: string[] = [];
    deps.startGitInitialization.mockImplementation(() => ({
      commit: async () => ({ kind: "initialized" }),
      settled: async () => {
        events.push("git:settled");
      },
    }));
    deps.runPackageManagerInstall.mockImplementation(async () => {
      events.push("install");
      throw new Error("install crashed");
    });

    await expect(runInitCommand(output, parentDirectory, "my-agent", {}, deps)).rejects.toThrow(
      "install crashed",
    );

    expect(events).toEqual(["install", "git:settled"]);
  });

  it("hands off to pnpm dev without extra configuration", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-dev-"));
    const output = logger();
    const deps = dependencies();

    await expect(
      runInitCommand(output, parentDirectory, "my-agent", {}, deps),
    ).resolves.toBeUndefined();
    expect(deps.spawnPackageManager).toHaveBeenCalledTimes(1);
    expect(deps.spawnPackageManager).toHaveBeenCalledWith(
      "pnpm",
      join(parentDirectory, "my-agent"),
      ["--reporter=silent", "exec", "eve", "dev", "--onboarded"],
    );
  });

  it("runs onboarding during the install and hands eve dev the typed messages", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-"));
    const projectPath = join(parentDirectory, "my-agent");
    const deps = dependencies();
    const events: string[] = [];
    const onboarding = fakeOnboarding({
      carriedInput: { queued: ["Help Alice", "and Bob"], draft: "plan their week" },
    });
    onboarding.setInstalling.mockImplementation((installing: boolean) => {
      if (!installing) events.push("installed");
    });
    deps.startInitOnboarding.mockImplementation(async (input) => {
      events.push(`onboarding:${input.projectPath}`);
      return onboarding;
    });
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _root, options) => {
      events.push("install");
      expect(options?.nonInteractive).toBe(true);
      return packageInstallResult();
    });
    let handedInput: { draft?: string; queued?: string } | undefined;
    deps.spawnPackageManager.mockImplementation(async () => {
      handedInput = {
        draft: process.env.EVE_INIT_INPUT,
        queued: process.env.EVE_INIT_QUEUED_INPUT,
      };
      return packageProcessResult();
    });

    try {
      await runInitCommand(logger(), parentDirectory, "my-agent", {}, deps);
    } finally {
      delete process.env.EVE_INIT_INPUT;
      delete process.env.EVE_INIT_QUEUED_INPUT;
    }

    expect(events).toEqual([`onboarding:${projectPath}`, "install", "installed"]);
    expect(onboarding.close).toHaveBeenCalled();
    expect(deps.spawnPackageManager).toHaveBeenCalledWith("pnpm", projectPath, [
      "--reporter=silent",
      "exec",
      "eve",
      "dev",
      "--onboarded",
    ]);
    expect(handedInput).toEqual({
      queued: JSON.stringify(["Help Alice", "and Bob"]),
      draft: "plan their week",
    });
  });

  it("prints the summary in place of the onboarding screen's preamble", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-cancel-"));
    const projectPath = join(parentDirectory, "my-agent");
    const output = logger();
    const deps = dependencies();
    deps.startInitOnboarding.mockResolvedValue(fakeOnboarding({ cancelled: true }));

    await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

    const preamble = deps.startInitOnboarding.mock.calls[0]?.[0].preamble?.map(stripAnsi);
    expect(preamble).toEqual([`○ Creating an eve agent in ${projectPath}`, ""]);
    const rows = await handedOffRows(deps);
    expect(rows).toEqual([`✓ Created an eve agent in ${projectPath} in 0ms`, ""]);
    expect(deps.spawnPackageManager.mock.calls[0]?.[2]).toContain("--onboarded");
  });

  it("restores the terminal before replaying a failed install under onboarding", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-fail-"));
    const output = logger();
    const deps = dependencies();
    const onboarding = fakeOnboarding();
    let errorsWhenClosed: number | undefined;
    onboarding.close.mockImplementation(async () => {
      errorsWhenClosed ??= output.errors.length;
      return {};
    });
    deps.startInitOnboarding.mockResolvedValue(onboarding);
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _path, options) => {
      options?.onOutput?.({ stream: "stderr", text: "npm error registry unavailable" });
      return packageInstallResult(1);
    });

    await expect(runInitCommand(output, parentDirectory, "my-agent", {}, deps)).rejects.toThrow(
      "Failed to install dependencies",
    );

    expect(errorsWhenClosed).toBe(0);
    expect(output.errors).toContain("npm error registry unavailable");
    expect(deps.spawnPackageManager).not.toHaveBeenCalled();
  });

  it("stops the install and removes the project when Ctrl-C interrupts onboarding", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-interrupt-"));
    const projectPath = join(parentDirectory, "my-agent");
    const output = logger();
    const deps = dependencies();
    const interrupt = new AbortController();
    const onboarding = fakeOnboarding({ cancelled: true, interrupted: interrupt.signal });
    deps.startInitOnboarding.mockResolvedValue(onboarding);
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _path, options) => {
      expect(options?.signal).toBe(interrupt.signal);
      interrupt.abort();
      return {
        kind: "installed",
        result: { ...packageProcessResult(), termination: { kind: "aborted" } },
      };
    });

    try {
      await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

      expect(onboarding.close).toHaveBeenCalled();
      expect(await pathExists(projectPath)).toBe(false);
      expect(output.messages).toContain(
        `Cancelled. eve removed the incomplete project at "${projectPath}".`,
      );
      expect(output.errors).toEqual([]);
      expect(process.exitCode).toBe(130);
      expect(deps.spawnPackageManager).not.toHaveBeenCalled();
    } finally {
      process.exitCode = undefined;
    }
  });

  it.each([
    ["while Git sets up", "git"],
    ["just as the install finishes", "install"],
  ] as const)(
    "keeps the project and stops before eve dev when Ctrl-C lands %s",
    async (_name, when) => {
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-interrupt-late-"));
      const projectPath = join(parentDirectory, "my-agent");
      const output = logger();
      const deps = dependencies();
      const interrupt = new AbortController();
      deps.startInitOnboarding.mockResolvedValue(
        fakeOnboarding({ cancelled: true, interrupted: interrupt.signal }),
      );
      deps.runPackageManagerInstall.mockImplementation(async () => {
        if (when === "install") interrupt.abort();
        return packageInstallResult();
      });
      const commit = vi.fn<GitInitialization["commit"]>(async () => {
        if (when === "git") interrupt.abort();
        return { kind: "initialized" };
      });
      deps.startGitInitialization.mockImplementation(() => ({
        commit,
        settled: async () => undefined,
      }));

      try {
        await runInitCommand(output, parentDirectory, "my-agent", {}, deps);

        expect(deps.startGitInitialization).toHaveBeenCalledWith(projectPath);
        expect(commit).toHaveBeenCalledOnce();
        await expect(pathExists(join(projectPath, "agent", "agent.ts"))).resolves.toBe(true);
        expect(output.messages.map(stripAnsi).join("\n")).toContain(
          `Cancelled before starting eve dev. To start it: cd ${JSON.stringify(projectPath)} && pnpm exec eve dev`,
        );
        expect(process.exitCode).toBe(130);
        expect(deps.spawnPackageManager).not.toHaveBeenCalled();
      } finally {
        process.exitCode = undefined;
      }
    },
    60_000,
  );

  it("makes the initial commit once onboarding finishes", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-commit-"));
    const deps = dependencies();
    const commit = vi.fn<GitInitialization["commit"]>(async () => ({ kind: "initialized" }));
    deps.startGitInitialization.mockImplementation(() => ({
      commit,
      settled: async () => undefined,
    }));
    const finished = Promise.withResolvers<{ cancelled: boolean }>();
    const installStarted = Promise.withResolvers<void>();
    deps.runPackageManagerInstall.mockImplementation(async () => {
      installStarted.resolve();
      return packageInstallResult();
    });
    deps.startInitOnboarding.mockResolvedValue({
      ...fakeOnboarding(),
      finished: finished.promise,
    });

    const run = runInitCommand(logger(), parentDirectory, "my-agent", {}, deps);
    try {
      await Promise.race([installStarted.promise, run]);
      expect(deps.runPackageManagerInstall).toHaveBeenCalled();
      await drainPendingTasks();
      expect(commit).not.toHaveBeenCalled();
    } finally {
      finished.resolve({ cancelled: false });
      await run.catch(() => {});
    }
    await run;

    expect(commit).toHaveBeenCalledOnce();
  });

  it("falls back to onboarding in eve dev when init can't open it", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-onboard-fallback-"));
    const deps = dependencies();
    deps.startInitOnboarding.mockRejectedValue(new Error("terminal UI unavailable"));

    await runInitCommand(logger(), parentDirectory, "my-agent", {}, deps);

    expect(deps.spawnPackageManager).toHaveBeenCalledWith(
      "pnpm",
      join(parentDirectory, "my-agent"),
      ["--reporter=silent", "exec", "eve", "dev", "--onboard"],
    );
  });

  it("categorizes a missing package manager without collecting process output", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-spawn-fail-"));
    const output = logger();
    const deps = dependencies();
    const terminalEvents: Array<{ failureCode?: string; result: string; step: string }> = [];
    deps.runPackageManagerInstall.mockResolvedValue({
      kind: "installed",
      result: {
        command: { executable: "pnpm", args: ["install"], cwd: parentDirectory },
        termination: { kind: "spawn-error", code: "ENOENT", message: "spawn pnpm ENOENT" },
        stdout: "",
      },
    });

    await expect(
      runInitCommand(
        output,
        parentDirectory,
        "my-agent",
        {},
        deps,
        undefined,
        (step, result, failureCode) => {
          terminalEvents.push({ failureCode, result, step });
        },
      ),
    ).rejects.toThrow("Failed to install dependencies");

    expect(output.errors).toEqual(["pnpm was not found. Install it before running this step."]);
    expect(terminalEvents).toEqual([
      {
        step: "install_dependencies",
        result: "error",
        failureCode: "package_manager_not_found",
      },
    ]);
  });

  it("preserves an existing host after install failure and prints the retry command", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-host-install-fail-"));
    const projectRoot = await createHostProject(parentDirectory);
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockResolvedValue(packageInstallResult(1));

    await expect(runInitCommand(output, projectRoot, ".", {}, deps)).rejects.toThrow(
      `install dependencies with pnpm in "${projectRoot}"`,
    );

    await expect(pathExists(join(projectRoot, "agent/agent.ts"))).resolves.toBe(true);
    expect(JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"))).toMatchObject({
      dependencies: { eve: "^0.6.0" },
    });
    expect(output.messages.join("\n")).toContain("Updated existing project:");
    expect(output.messages.join("\n")).toContain("Created agent/agent.ts");
    expect(output.messages.join("\n")).toContain(
      "Added dependencies: @vercel/connect, ai, eve, zod",
    );
  });

  it("replays only the actionable npm error, dropping silly/verbose/http/timing noise", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-npm-noise-"));
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _projectPath, options) => {
      options?.onOutput?.({ stream: "stderr", text: "npm silly logfile start cleaning logs" });
      options?.onOutput?.({ stream: "stderr", text: "npm verbose cli /usr/local/bin/node" });
      options?.onOutput?.({
        stream: "stderr",
        text: "npm http fetch GET 200 https://registry.npmjs.org/eve 41ms",
      });
      options?.onOutput?.({ stream: "stderr", text: "npm timing idealTree Completed in 42ms" });
      options?.onOutput?.({ stream: "stderr", text: "npm error code ERESOLVE" });
      options?.onOutput?.({
        stream: "stderr",
        text: "npm error ERESOLVE unable to resolve dependency tree",
      });
      return packageInstallResult(1);
    });

    await expect(runInitCommand(output, parentDirectory, "my-agent", {}, deps)).rejects.toThrow(
      "Failed to install dependencies",
    );

    expect(output.errors).toEqual([
      "npm error code ERESOLVE",
      "npm error ERESOLVE unable to resolve dependency tree",
    ]);
    expect(output.errors.join("\n")).not.toMatch(/npm (?:silly|verbose|http|timing)/u);
  });

  it("replays only the final npm detail lines when filtering leaves no error", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-npm-fallback-"));
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _projectPath, options) => {
      for (let index = 0; index < 25; index += 1) {
        options?.onOutput?.({ stream: "stderr", text: `npm silly step ${index}` });
      }
      options?.onOutput?.({ stream: "stderr", text: "" });
      return packageInstallResult(1);
    });

    await expect(runInitCommand(output, parentDirectory, "my-agent", {}, deps)).rejects.toThrow(
      "Failed to install dependencies",
    );

    expect(output.errors).toHaveLength(21);
    expect(output.errors.at(0)).toContain("Earlier install output omitted");
    expect(output.errors.at(1)).toBe("npm silly step 5");
    expect(output.errors.at(-1)).toBe("npm silly step 24");
  });

  it("streams init phases and package-manager output as debug logs", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-debug-"));
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockImplementation(async (_kind, _projectPath, options) => {
      options?.onOutput?.({ stream: "stdout", text: "Progress: resolved 62, reused 62, done" });
      return packageInstallResult();
    });

    const previous = process.env.EVE_LOG_LEVEL;
    process.env.EVE_LOG_LEVEL = "debug";
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runInitCommand(output, parentDirectory, "my-agent", {}, deps);
      const debugLines = consoleLog.mock.calls.map((call) => String(call[0]));
      expect(debugLines).toContain("[eve:init] creating agent");
      expect(
        debugLines.some((line) => line.startsWith("[eve:init] installing dependencies with")),
      ).toBe(true);
      expect(debugLines).toContain("[eve:init] Progress: resolved 62, reused 62, done");
      expect(debugLines).toContain("[eve:init] starting git repository setup");
      expect(debugLines).toContain("[eve:init] committing git repository");
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ progressDetails: false }),
      );
    } finally {
      consoleLog.mockRestore();
      if (previous === undefined) {
        delete process.env.EVE_LOG_LEVEL;
      } else {
        process.env.EVE_LOG_LEVEL = previous;
      }
    }
  });

  it("reports a failed install as failed under debug", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-debug-failure-"));
    const output = logger();
    const deps = dependencies();
    deps.runPackageManagerInstall.mockResolvedValue(packageInstallResult(1));

    const previous = process.env.EVE_LOG_LEVEL;
    process.env.EVE_LOG_LEVEL = "debug";
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(runInitCommand(output, parentDirectory, "my-agent", {}, deps)).rejects.toThrow(
        "Failed to install dependencies",
      );
      const debugLines = consoleLog.mock.calls.map((call) => String(call[0]));
      expect(debugLines.some((line) => line.includes("dependency installation failed"))).toBe(true);
      expect(debugLines.some((line) => line.includes("dependencies installed"))).toBe(false);
    } finally {
      consoleLog.mockRestore();
      if (previous === undefined) {
        delete process.env.EVE_LOG_LEVEL;
      } else {
        process.env.EVE_LOG_LEVEL = previous;
      }
    }
  });

  it.each(["npm", "pnpm", "yarn", "bun"] as const)(
    "keeps %s output behind one native progress row",
    async (manager) => {
      vi.stubEnv("CI", "");
      vi.stubEnv("TERM", "xterm-256color");
      const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-progress-"));
      const output = logger();
      const deps = dependencies();
      deps.startInitOnboarding.mockRejectedValue(new Error("terminal UI unavailable"));
      const screen = new MockScreen({ columns: 80, rows: 10 });
      const snapshots: string[] = [];
      const isTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      const columnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");

      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: screen.columns,
      });
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        screen.write(chunk);
        snapshots.push(screen.snapshot());
        return true;
      });
      deps.detectInvokingPackageManager.mockReturnValue(manager);
      deps.runPackageManagerInstall.mockImplementation(async (_kind, _projectPath, options) => {
        options?.onOutput?.({ stream: "stderr", text: "npm silly config load:file:/tmp/.npmrc" });
        options?.onOutput?.({
          stream: "stderr",
          text: "npm silly fetch manifest @vercel/connect@0.2.2",
        });
        options?.onOutput?.({ stream: "stderr", text: "npm silly fetch manifest zod@4.5.4" });
        options?.onOutput?.({
          stream: "stderr",
          text: "npm http fetch GET https://registry.npmjs.org/@vercel%2fconnect attempt 1 failed with ENOTFOUND",
        });
        options?.onOutput?.({ stream: "stdout", text: `Downloading ${"package".repeat(20)}` });
        return packageInstallResult();
      });

      try {
        await runInitCommand(output, parentDirectory, "my-agent", {}, deps);
      } finally {
        if (isTtyDescriptor === undefined) {
          Reflect.deleteProperty(process.stdout, "isTTY");
        } else {
          Object.defineProperty(process.stdout, "isTTY", isTtyDescriptor);
        }
        if (columnsDescriptor === undefined) {
          Reflect.deleteProperty(process.stdout, "columns");
        } else {
          Object.defineProperty(process.stdout, "columns", columnsDescriptor);
        }
      }

      const rendered = snapshots.join("\n");
      expect(rendered).toContain("Creating agent");
      expect(rendered).toContain("Installing dependencies");
      expect(rendered).toContain(`${manager} · 0s`);
      expect(rendered).not.toContain("Resolving");
      expect(rendered).not.toContain("ENOTFOUND");
      expect(rendered).not.toContain("Downloading");
      expect(rendered).not.toContain("config load:file");
      expect(rendered).toContain("Initializing Git");
      expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
        manager,
        join(parentDirectory, "my-agent"),
        expect.objectContaining({ progressDetails: false }),
      );
      for (const snapshot of snapshots.filter(Boolean)) {
        expect(snapshot.split("\n")).toHaveLength(1);
        expect([...snapshot].length).toBeLessThan(screen.columns);
      }
    },
  );

  it("scaffolds a sibling project from a directory whose package.json already lists eve without agent files", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-empty-eve-host-"));
    const hostRoot = await createHostProject(parentDirectory, {
      name: "scratch-host",
      dependencies: { eve: "^0.6.0" },
    });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, hostRoot, "my-agent", { nonInteractive: true }, deps);

    await expect(pathExists(join(hostRoot, "my-agent", "agent/instructions.md"))).resolves.toBe(
      true,
    );
    await expect(pathExists(join(hostRoot, "my-agent", "AGENTS.md"))).resolves.toBe(true);
  });

  it("adds agent files to an existing package that already lists eve without agent files", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-add-eve-host-"));
    const hostRoot = await createHostProject(parentDirectory, {
      name: "scratch-host",
      dependencies: { eve: "^0.6.0" },
    });
    const output = logger();
    const deps = dependencies();

    await runInitCommand(output, hostRoot, ".", { nonInteractive: true }, deps);

    await expect(pathExists(join(hostRoot, "agent/instructions.md"))).resolves.toBe(true);
    await expect(pathExists(join(hostRoot, "agent/agent.ts"))).resolves.toBe(true);
  });

  it("uses detectDefaultPackageManager when no workspace lockfile or invoking user agent is set", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-default-pm-"));
    const output = logger();
    const deps = {
      ...dependencies(),
      detectDefaultPackageManager: vi.fn(() => "npm" as const),
    };

    await runInitCommand(output, parentDirectory, "my-agent", { nonInteractive: true }, deps);

    expect(deps.detectDefaultPackageManager).toHaveBeenCalledOnce();
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "npm",
      join(parentDirectory, "my-agent"),
      expect.anything(),
    );
  });

  it("uses detectDefaultPackageManager for an existing project when no lockfile or invoking user agent is set", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "eve-init-existing-default-pm-"));
    const hostRoot = join(parentDirectory, "scratch-host");
    await mkdir(hostRoot, { recursive: true });
    await writeFile(
      join(hostRoot, "package.json"),
      `${JSON.stringify({ name: "scratch-host", dependencies: { eve: "^0.6.0" } }, null, 2)}\n`,
      "utf8",
    );
    const output = logger();
    const deps = {
      ...dependencies(),
      detectDefaultPackageManager: vi.fn(() => "npm" as const),
    };

    await runInitCommand(output, hostRoot, ".", { nonInteractive: true }, deps);

    expect(deps.detectDefaultPackageManager).toHaveBeenCalledOnce();
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith("npm", hostRoot, expect.anything());
  });
});
