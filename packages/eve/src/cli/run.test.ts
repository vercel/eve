import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createCliProgram, resolveDevUiMode, resolveTuiDisplayOptions, runCli } from "#cli/run.js";
import { cliTelemetryCommandPaths, internalCliCommandPaths } from "#cli/telemetry/index.js";
import { MockScreen } from "#testing/tui/mock-terminal.js";
import type { RunDevelopmentTuiInput } from "#cli/dev/tui/tui.js";
import type { DevelopmentServerOptions } from "#internal/nitro/host/types.js";
import { EVE_MESSAGE_STREAM_VERSION, EVE_STREAM_VERSION_HEADER } from "#protocol/session-http.js";
import { encodeTestLine, testTurnFacts } from "#testing/events.js";
import type { SessionEvent } from "#protocol/session-event.js";

function resolvedProject(appRoot: string) {
  return { agentRoot: `${appRoot}/agent`, appRoot, layout: "nested" as const };
}

const { runDeployCommand, runInitCommand, runSetCommand } = vi.hoisted(() => ({
  runDeployCommand: vi.fn(async () => {}),
  runInitCommand: vi.fn(async () => {}),
  runSetCommand: vi.fn(async () => {}),
}));

vi.mock("#cli/application-root.js", () => ({
  findCliApplicationRoot: vi.fn(async () => undefined),
  resolveCliApplicationProject: vi.fn(async (cwd: string) => resolvedProject(cwd)),
}));
vi.mock("#cli/commands/deploy.js", () => ({ runDeployCommand }));
vi.mock("#cli/commands/init.js", () => ({ runInitCommand }));
vi.mock("#cli/commands/set.js", () => ({ runSetCommand }));
vi.mock("#internal/project-context.js", () => ({
  findEveProjectContext: vi.fn(async () => undefined),
  resolveEveProjectContext: vi.fn(async (appRoot: string) => ({
    appRoot,
    environmentRoot: appRoot,
    kind: "standalone",
  })),
}));

async function withInteractiveTerminal<T>(
  fn: () => Promise<T>,
  stdoutWrites: string[] = [],
): Promise<T> {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdoutWrites.push(String(chunk));
    return true;
  });
  try {
    return await fn();
  } finally {
    stdoutWrite.mockRestore();
    if (stdinDescriptor !== undefined) {
      Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
    } else {
      Reflect.deleteProperty(process.stdin, "isTTY");
    }
    if (stdoutDescriptor !== undefined) {
      Object.defineProperty(process.stdout, "isTTY", stdoutDescriptor);
    } else {
      Reflect.deleteProperty(process.stdout, "isTTY");
    }
  }
}

async function runInteractiveDev(
  argv: string[],
  runtime: NonNullable<Parameters<typeof runCli>[2]> = {},
) {
  const runDevelopmentTui = vi.fn(async () => {});
  await withInteractiveTerminal(() =>
    runCli(argv, { error: () => {}, log: () => {} }, { ...runtime, runDevelopmentTui }),
  );
  return runDevelopmentTui;
}

describe("CLI command registration", () => {
  it("keeps telemetry's command allowlist aligned with registered commands", () => {
    const program = createCliProgram(
      { error: () => {}, log: () => {} },
      {},
      {
        resolve: async () => {},
        resolveAgent: async () => undefined as never,
        root: process.cwd(),
      },
      { trackDevContext: () => {}, trackSetupStep: () => {}, trackSetupTerminal: () => {} },
    );
    const paths: string[] = [];
    const visit = (command: (typeof program.commands)[number], parentPath = ""): void => {
      const path = [parentPath, command.name()].filter(Boolean).join(":");
      paths.push(path);
      for (const child of command.commands) visit(child, path);
    };
    for (const command of program.commands) visit(command);

    expect([...cliTelemetryCommandPaths, ...internalCliCommandPaths].sort()).toEqual(paths.sort());
  });

  it("lists the current project creation and Vercel commands", async () => {
    const output: string[] = [];

    await runCli(["--help"], {
      error: (message) => output.push(message),
      log: (message) => output.push(message),
    });

    const help = output.join("\n");
    expect(help).toContain("init [options] [target]");
    expect(help).toContain("set");
    expect(help).toContain("link");
    expect(help).toContain("deploy");
    expect(help).toContain("registry");
    expect(help).toContain("telemetry");
    expect(help).not.toContain("setup [options] <item>");
  });

  it("lists the trace sampling opt-out on deploy", async () => {
    const output: string[] = [];

    await runCli(["deploy", "--help"], {
      error: (message) => output.push(message),
      log: (message) => output.push(message),
    });

    expect(output.join("\n")).toContain("--no-trace-sampling");
  });

  it("forwards model settings to the set command", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runSetCommand.mockClear();

    await runCli(["set", "model", "openai/gpt-5.6-sol", "--reasoning", "high"], logger);

    expect(runSetCommand).toHaveBeenCalledWith(logger, resolve(process.cwd()), {
      model: "openai/gpt-5.6-sol",
      reasoning: "high",
    });
  });

  it("runs deploy from a workspace root without application discovery", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const resolveProject = vi.fn(async () => {
      throw new Error("application discovery must not run for a workspace root");
    });
    runDeployCommand.mockClear();

    await runCli(["deploy"], logger, { resolveApplicationProject: resolveProject });

    expect(resolveProject).not.toHaveBeenCalled();
    expect(runDeployCommand).toHaveBeenCalledWith(logger, resolve(process.cwd()), undefined, {
      nonInteractive: undefined,
      project: undefined,
      team: undefined,
      traceSampling: true,
      yes: undefined,
    });
  });

  it("lets deploy opt out of default trace sampling for a new project", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runDeployCommand.mockClear();

    await runCli(["deploy", "--no-trace-sampling"], logger);

    expect(runDeployCommand).toHaveBeenCalledWith(logger, resolve(process.cwd()), undefined, {
      nonInteractive: undefined,
      project: undefined,
      team: undefined,
      traceSampling: false,
      yes: undefined,
    });
  });

  it("runs project commands with the resolved application root", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const resolveProject = vi.fn(async () => resolvedProject("/workspace/weather"));
    runSetCommand.mockClear();

    await runCli(["set", "model", "openai/gpt-5.6-sol"], logger, {
      resolveApplicationProject: resolveProject,
    });

    expect(resolveProject).toHaveBeenCalledWith(resolve(process.cwd()));
    expect(runSetCommand).toHaveBeenCalledWith(logger, "/workspace/weather", {
      model: "openai/gpt-5.6-sol",
      reasoning: undefined,
    });
  });

  it("does not resolve an application root for command help", async () => {
    const resolveProject = vi.fn(async () => resolvedProject("/workspace/weather"));

    await runCli(
      ["set", "model", "--help"],
      { error: vi.fn(), log: vi.fn() },
      {
        resolveApplicationProject: resolveProject,
      },
    );

    expect(resolveProject).not.toHaveBeenCalled();
  });

  it("lists model and reasoning options for the set command", async () => {
    const output: string[] = [];

    await runCli(["set", "model", "--help"], {
      error: (message) => output.push(message),
      log: (message) => output.push(message),
    });

    const help = output.join("\n");
    expect(help).toContain("[model]");
    expect(help).toContain("--reasoning <effort>");
  });

  it("rejects unsupported reasoning before running the set command", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runSetCommand.mockClear();

    await expect(runCli(["set", "reasoning", "extreme"], logger)).rejects.toThrow();

    expect(runSetCommand).not.toHaveBeenCalled();
  });

  it("lists registry installation and setup options", async () => {
    const output: string[] = [];
    const logger = {
      error: (message: string) => output.push(message),
      log: (message: string) => output.push(message),
    };

    await runCli(["add", "--help"], logger).catch(() => {});

    const help = output.join("\n");
    expect(help).toContain("--overwrite");
    expect(help).toContain("--skip-install");
    expect(help).toContain("--skip-setup");
    expect(help).toContain("--yes");
    expect(help).not.toContain("--silent");
    expect(help).not.toContain("--skip-fonts");
    expect(help).not.toContain("--path");
  });

  it("shows add help and registry search guidance when no item is provided", async () => {
    const errors: string[] = [];
    const output: string[] = [];

    await runCli(["add"], {
      error: (message) => errors.push(message),
      log: (message) => output.push(message),
    });

    const help = output.join("\n");
    expect(errors).toEqual([]);
    expect(help).toContain("Usage: eve add [options] [item]");
    expect(help).toContain("eve registry search <query>");
  });

  it("registers JSON output and a search result limit for registry discovery commands", async () => {
    const output: string[] = [];
    const logger = {
      error: (message: string) => output.push(message),
      log: (message: string) => output.push(message),
    };

    await runCli(["registry", "list", "--help"], logger).catch(() => {});
    await runCli(["registry", "search", "--help"], logger).catch(() => {});

    const help = output.join("\n");
    expect(help).toContain("--json");
    expect(help).toContain("--limit <count>");
    expect(help).toContain("default: 10");
  });

  it("registers only supported shadcn registry commands", async () => {
    const output: string[] = [];
    const logger = {
      error: (message: string) => output.push(message),
      log: (message: string) => output.push(message),
    };

    await runCli(["registry", "--help"], logger).catch(() => {});

    const help = output.join("\n");
    expect(help).toContain("add <registries...>");
    expect(help).toContain("list [options]");
    expect(help).toContain("search [options] <query>");
    expect(help).toContain("view [options] <item>");
    expect(help).not.toContain("remove [arguments...]");
    expect(help).not.toContain("sources [arguments...]");
  });

  it("registers the diagnostic logs commands", async () => {
    const output: string[] = [];
    const logger = {
      error: (message: string) => output.push(message),
      log: (message: string) => output.push(message),
    };

    await runCli(["logs", "--help"], logger).catch(() => {});

    const help = output.join("\n");
    expect(help).toContain("show [options] [logid]");
    expect(help).toContain("ls");
  });

  it("registers the local trace inspection commands", async () => {
    const output: string[] = [];
    const logger = {
      error: (message: string) => output.push(message),
      log: (message: string) => output.push(message),
    };

    await runCli(["traces", "--help"], logger).catch(() => {});

    const help = output.join("\n");
    expect(help).toContain("Usage: eve traces [options] [trace]");
    expect(help).not.toContain("show <trace>");
    expect(help).toContain("ls");
  });

  it("keeps info JSON output machine-readable", async () => {
    const output: string[] = [];
    const printApplicationInfo = vi.fn(async (logger: { log(message: string): void }) => {
      logger.log(JSON.stringify({ status: "ready" }));
    });

    await runCli(
      ["info", "--json"],
      { error: vi.fn(), log: (message) => output.push(message) },
      { printApplicationInfo },
    );

    expect(JSON.parse(output.join("\n"))).toEqual({ status: "ready" });
  });
});

describe("bare eve command", () => {
  it("runs init in the current directory when no eve project is detected", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const findApplicationRoot = vi.fn(async () => undefined);
    runInitCommand.mockClear();

    await runCli([], logger, { findApplicationRoot });

    expect(findApplicationRoot).toHaveBeenCalledWith(resolve(process.cwd()));
    expect(runInitCommand).toHaveBeenCalledWith(
      logger,
      resolve(process.cwd()),
      undefined,
      {
        agents: undefined,
        channelWebNextjs: undefined,
        model: undefined,
        reasoning: undefined,
      },
      undefined,
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ trackSetupStep: expect.any(Function) }),
    );
  });

  it("runs dev from the enclosing eve application", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const findApplicationRoot = vi.fn(async () => "/resolved/app");
    const close = vi.fn(async () => {});
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "started" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close,
    }));
    const runDevelopmentTui = vi.fn(async () => {});
    runInitCommand.mockClear();

    await withInteractiveTerminal(() =>
      runCli([], logger, { findApplicationRoot, runDevelopmentTui, startHost }),
    );

    expect(findApplicationRoot).toHaveBeenCalledWith(resolve(process.cwd()));
    expect(startHost).toHaveBeenCalledWith("/resolved/app", {
      resume: undefined,
      existing: "attach-if-unconfigured",
      host: undefined,
      onBootProgress: expect.any(Function),
      output: undefined,
      port: undefined,
    });
    expect(runDevelopmentTui).toHaveBeenCalledOnce();
    expect(runInitCommand).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not inspect the project when a command is explicit", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const findApplicationRoot = vi.fn(async () => undefined);

    await runCli(["init"], logger, { findApplicationRoot });

    expect(findApplicationRoot).not.toHaveBeenCalled();
  });
});

describe("eve init compatibility flags", () => {
  it("lists the supported init options", async () => {
    const output: string[] = [];

    await runCli(["init", "--help"], {
      error: (message) => output.push(message),
      log: (message) => output.push(message),
    });

    const help = output.join("\n");
    expect(help).toContain("-y, --yes");
    expect(help).toContain("<model>");
    expect(help).toContain("--reasoning <effort>");
    expect(help).toContain("-n, --non-interactive");
    expect(help).not.toContain("--channel-web-nextjs");
  });

  it("still accepts the hidden --channel-web-nextjs flag", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runInitCommand.mockClear();

    await runCli(["init", "my-agent", "--channel-web-nextjs"], logger);

    expect(runInitCommand).toHaveBeenCalledWith(
      logger,
      resolve(process.cwd()),
      "my-agent",
      expect.objectContaining({ channelWebNextjs: true }),
      undefined,
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ trackSetupStep: expect.any(Function) }),
    );
  });

  it("does not print the boot banner because interactive onboarding owns its header", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };

    await runCli(["init", "my-agent"], logger);

    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("☰eve"));
  });

  it("forwards model settings to the init command", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runInitCommand.mockClear();

    await runCli(
      ["init", "my-agent", "--model", "openai/gpt-5.6-sol", "--reasoning", "high"],
      logger,
    );

    expect(runInitCommand).toHaveBeenCalledWith(
      logger,
      resolve(process.cwd()),
      "my-agent",
      {
        agents: undefined,
        channelWebNextjs: undefined,
        model: "openai/gpt-5.6-sol",
        reasoning: "high",
        nonInteractive: undefined,
      },
      undefined,
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ trackSetupStep: expect.any(Function) }),
    );
  });

  it("forwards -n to the init command", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runInitCommand.mockClear();

    await runCli(["init", "my-agent", "-n"], logger);

    expect(runInitCommand).toHaveBeenCalledWith(
      logger,
      resolve(process.cwd()),
      "my-agent",
      {
        agents: undefined,
        channelWebNextjs: undefined,
        model: undefined,
        reasoning: undefined,
        nonInteractive: true,
      },
      undefined,
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ trackSetupStep: expect.any(Function) }),
    );
  });

  it("rejects unsupported reasoning before running the init command", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    runInitCommand.mockClear();

    await expect(runCli(["init", "my-agent", "--reasoning", "extreme"], logger)).rejects.toThrow();

    expect(runInitCommand).not.toHaveBeenCalled();
  });

  it("still rejects unknown init options", async () => {
    await expect(
      runCli(["init", "my-agent", "--template"], { error: () => {}, log: () => {} }),
    ).rejects.toThrow();
  });
});

describe("eve CLI malformed argument handling", () => {
  it("prints the setup guide for a coding agent when init has too many targets", async () => {
    const output: string[] = [];

    await expect(
      runCli(
        ["init", "first", "second"],
        { error: (message) => output.push(message), log: (message) => output.push(message) },
        { isCodingAgentLaunch: async () => true },
      ),
    ).rejects.toThrow();

    expect(output.join("\n")).toContain("Set up an eve agent");
  });

  it("still surfaces the usage error for commands other than init", async () => {
    await expect(
      runCli(["dev", "--unknown-flag"], { error: () => {}, log: () => {} }),
    ).rejects.toThrow();
  });

  it.each(["0", "101", "many"])("rejects invalid registry search limit %s", async (limit) => {
    await expect(
      runCli(["registry", "search", "web", "--limit", limit], {
        error: () => {},
        log: () => {},
      }),
    ).rejects.toThrow();
  });
});

describe("eve dev --input", () => {
  it("forwards the initial draft to the interactive TUI", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://example.com",
      "--input",
      "/model",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        initialInput: "/model",
        target: {
          kind: "remote",
          serverUrl: "https://example.com/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("rejects the option when the terminal cannot run the interactive UI", async () => {
    await expect(
      runCli(
        ["remote", "connect", "--url", "https://example.com", "--input", "/model"],
        { error: () => {}, log: () => {} },
        { runDevelopmentTui: vi.fn(async () => {}) },
      ),
    ).rejects.toThrow("eve remote connect requires an interactive terminal.");
  });

  it.each([false, true])(
    "starts the composer before the host is ready (onboard: %s)",
    async (onboard) => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      const startup = {
        renderer: {},
        finish: vi.fn(() => ({ draft: "", queued: [] })),
        shutdown: vi.fn(async () => {}),
      };
      const startDevelopmentTuiStartup = vi.fn(async () => startup);
      const runDevelopmentTui = vi.fn(async () => {});
      const onboardingResult = { outcome: { message: "", summary: "Connected" } };
      const runStartupOnboarding = vi.fn(async () => onboardingResult);
      vi.doMock("#cli/dev/tui/startup.js", () => ({ startDevelopmentTuiStartup }));
      vi.doMock("#cli/dev/tui/startup-onboarding.js", () => ({ runStartupOnboarding }));
      vi.doMock("#cli/dev/tui/tui.js", () => ({ runDevelopmentTui }));
      const startHost = vi.fn(() => ({
        start: async () => {
          await ready;
          return {
            kind: "started" as const,
            appRoot: "/canonical/app",
            url: "http://127.0.0.1:4321/",
          };
        },
        close: async () => {},
      }));
      try {
        await withInteractiveTerminal(async () => {
          const run = runCli(
            onboard ? ["dev", "--onboard"] : ["dev"],
            { error: () => {}, log: () => {} },
            { startHost },
          );
          try {
            await vi.waitFor(() => expect(startDevelopmentTuiStartup).toHaveBeenCalledOnce());
            if (onboard)
              await vi.waitFor(() => expect(runStartupOnboarding).toHaveBeenCalledOnce());
            expect(runDevelopmentTui).not.toHaveBeenCalled();
          } finally {
            release();
            await run;
          }
        });
        expect(runDevelopmentTui).toHaveBeenCalledWith(expect.objectContaining({ startup }));
        if (onboard) {
          expect(runDevelopmentTui).toHaveBeenCalledWith(
            expect.objectContaining({ startupOnboarding: onboardingResult }),
          );
        } else {
          expect(runStartupOnboarding).not.toHaveBeenCalled();
        }
      } finally {
        vi.doUnmock("#cli/dev/tui/startup.js");
        vi.doUnmock("#cli/dev/tui/startup-onboarding.js");
        vi.doUnmock("#cli/dev/tui/tui.js");
      }
    },
  );

  it("stops onboarding before shutting down when the host fails to start", async () => {
    const order: string[] = [];
    const startup = {
      renderer: {},
      finish: vi.fn(() => ({ draft: "", queued: [] })),
      shutdown: vi.fn(async () => {
        order.push("shutdown");
      }),
    };
    let fail!: (error: Error) => void;
    const runStartupOnboarding = vi.fn(
      async (input: { signal: AbortSignal }) =>
        await new Promise((resolve) => {
          input.signal.addEventListener("abort", () => {
            order.push("onboarding stopped");
            resolve({ outcome: { cancelled: true } });
          });
        }),
    );
    vi.doMock("#cli/dev/tui/startup.js", () => ({
      startDevelopmentTuiStartup: vi.fn(async () => startup),
    }));
    vi.doMock("#cli/dev/tui/startup-onboarding.js", () => ({ runStartupOnboarding }));
    const startHost = vi.fn(() => ({
      start: async () =>
        await new Promise<never>((_, reject) => {
          fail = reject;
        }),
      close: async () => {},
    }));
    try {
      await withInteractiveTerminal(async () => {
        const run = runCli(["dev", "--onboard"], { error: () => {}, log: () => {} }, { startHost });
        await vi.waitFor(() => expect(runStartupOnboarding).toHaveBeenCalledOnce());
        fail(new Error("port in use"));
        await expect(run).rejects.toThrow("port in use");
      });
      expect(order).toEqual(["onboarding stopped", "shutdown"]);
    } finally {
      vi.doUnmock("#cli/dev/tui/startup.js");
      vi.doUnmock("#cli/dev/tui/startup-onboarding.js");
    }
  });

  describe("onboarding on the startup screen", () => {
    function startupScreen() {
      let requestExit!: () => void;
      const startup = {
        renderer: {},
        finish: vi.fn(() => ({ draft: "", queued: [] })),
        shutdown: vi.fn(async () => {}),
      };
      const startDevelopmentTuiStartup = vi.fn(async (input: { onExitRequest: () => void }) => {
        requestExit = input.onExitRequest;
        return startup;
      });
      const signals: AbortSignal[] = [];
      const settle = Promise.withResolvers<{ outcome: { message?: string; cancelled?: true } }>();
      const runStartupOnboarding = vi.fn(
        async (input: {
          signal: AbortSignal;
          onOnboardingStep?: (event: { flow: "onboarding"; step: "model_provider" }) => void;
        }) => {
          signals.push(input.signal);
          input.onOnboardingStep?.({ flow: "onboarding", step: "model_provider" });
          input.signal.addEventListener("abort", () =>
            settle.resolve({ outcome: { cancelled: true } }),
          );
          return await settle.promise;
        },
      );
      const runDevelopmentTui = vi.fn(async () => {});
      vi.doMock("#cli/dev/tui/startup.js", () => ({ startDevelopmentTuiStartup }));
      vi.doMock("#cli/dev/tui/startup-onboarding.js", () => ({ runStartupOnboarding }));
      vi.doMock("#cli/dev/tui/tui.js", () => ({ runDevelopmentTui }));
      return {
        startup,
        runDevelopmentTui,
        onboardingSignal: () => signals[0],
        finishOnboarding: () => settle.resolve({ outcome: { message: "" } }),
        requestExit: () => requestExit(),
        opened: () => vi.waitFor(() => expect(runStartupOnboarding).toHaveBeenCalledOnce()),
      };
    }

    afterEach(() => {
      vi.doUnmock("#cli/dev/tui/startup.js");
      vi.doUnmock("#cli/dev/tui/startup-onboarding.js");
      vi.doUnmock("#cli/dev/tui/tui.js");
    });

    it.each([
      ["attaches to an existing server", "existing" as const],
      ["starts a server that keeps running", "started" as const],
    ])("keeps onboarding open when eve dev %s", async (_name, kind) => {
      const screen = startupScreen();
      const startHost = vi.fn(() => ({
        start: async () => ({ kind, appRoot: "/canonical/app", url: "http://127.0.0.1:4321/" }),
        wait: () => new Promise<void>(() => {}),
        close: async () => {},
      }));

      await withInteractiveTerminal(async () => {
        const run = runCli(["dev", "--onboard"], { error: () => {}, log: () => {} }, { startHost });
        await screen.opened();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(screen.onboardingSignal()?.aborted).toBe(false);
        screen.finishOnboarding();
        await run;
      });

      expect(screen.runDevelopmentTui).toHaveBeenCalledOnce();
    });

    it("stops onboarding and reports the server's exit when it exits after starting", async () => {
      const screen = startupScreen();
      const exited = Promise.withResolvers<void>();
      const startHost = vi.fn(() => ({
        start: async () => ({
          kind: "started" as const,
          appRoot: "/canonical/app",
          url: "http://127.0.0.1:4321/",
        }),
        wait: () => exited.promise,
        close: async () => {},
      }));

      await withInteractiveTerminal(async () => {
        const run = runCli(["dev", "--onboard"], { error: () => {}, log: () => {} }, { startHost });
        await screen.opened();
        exited.reject(new Error("server crashed"));
        await expect(run).rejects.toThrow("server crashed");
      });

      expect(screen.onboardingSignal()?.aborted).toBe(true);
      expect(screen.startup.shutdown).toHaveBeenCalled();
      expect(screen.runDevelopmentTui).not.toHaveBeenCalled();
    });

    it("stops onboarding without loading the full UI when eve dev is stopped", async () => {
      const screen = startupScreen();
      const startHost = vi.fn(() => ({
        start: () => new Promise<never>(() => {}),
        close: async () => {},
      }));

      const telemetry = {
        trackDevContext: vi.fn(),
        trackSetupStep: vi.fn(),
        trackSetupTerminal: vi.fn(),
      };
      const program = createCliProgram(
        { error: () => {}, log: () => {} },
        { startHost },
        {
          resolve: async () => {},
          resolveAgent: async () => ({
            appRoot: "/app",
            environmentRoot: "/app",
            kind: "standalone" as const,
          }),
          root: "/app",
        },
        telemetry,
      );

      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      try {
        await withInteractiveTerminal(async () => {
          const run = program.parseAsync(["dev", "--onboard"], { from: "user" });
          await screen.opened();
          screen.requestExit();
          await run;
        });
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 5_000 });
      } finally {
        exit.mockRestore();
      }

      expect(screen.onboardingSignal()?.aborted).toBe(true);
      expect(telemetry.trackSetupTerminal).toHaveBeenCalledExactlyOnceWith({
        flow: "onboarding",
        step: "model_provider",
        result: "cancelled",
      });
      expect(screen.startup.shutdown).toHaveBeenCalled();
      expect(screen.runDevelopmentTui).not.toHaveBeenCalled();
    });
  });

  it.each([["dev"], ["remote", "connect", "--url", "https://example.com"]])(
    "passes --show-* display flags through %s",
    async (...command) => {
      const startHost = vi.fn(() => ({
        start: async () => ({
          kind: "existing" as const,
          appRoot: "/canonical/app",
          url: "http://127.0.0.1:4321/",
        }),
        close: async () => {},
      }));
      const runDevelopmentTui = await runInteractiveDev(
        [
          ...command,
          "--show-tools",
          "hidden",
          "--show-reasoning",
          "collapsed",
          "--show-subagents",
          "full",
          "--show-connection-auth",
          "hidden",
          "--assistant-response-stats",
          "tokens",
          "--context-size",
          "200000",
          "--logs",
          "warn",
        ],
        { startHost },
      );
      expect(runDevelopmentTui).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: "hidden",
          reasoning: "collapsed",
          subagents: "full",
          connectionAuth: "hidden",
          assistantResponseStats: "tokens",
          contextSize: 200000,
          logs: "warn",
        }),
      );
    },
  );

  it("pre-fills the prompt eve init carried over, without passing it to child processes", async () => {
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "existing" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close: async () => {},
    }));
    process.env.EVE_INIT_INPUT = "Help Alice plan her week";
    try {
      const runDevelopmentTui = await runInteractiveDev(["dev", "--onboarded"], { startHost });
      expect(runDevelopmentTui).toHaveBeenCalledWith(
        expect.objectContaining({ initialInput: "Help Alice plan her week" }),
      );
      expect(process.env.EVE_INIT_INPUT).toBeUndefined();
    } finally {
      delete process.env.EVE_INIT_INPUT;
    }
  });

  it("keeps messages queued during eve init queued on the startup screen", async () => {
    const startup = {
      renderer: {},
      finish: vi.fn(() => ({ draft: "", queued: [] })),
      shutdown: vi.fn(async () => {}),
    };
    const startDevelopmentTuiStartup = vi.fn(async () => startup);
    vi.doMock("#cli/dev/tui/startup.js", () => ({ startDevelopmentTuiStartup }));
    vi.doMock("#cli/dev/tui/tui.js", () => ({ runDevelopmentTui: vi.fn(async () => {}) }));
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "existing" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close: async () => {},
    }));
    process.env.EVE_INIT_QUEUED_INPUT = JSON.stringify(["Help Alice", "and Bob"]);
    try {
      await withInteractiveTerminal(async () => {
        await runCli(["dev", "--onboarded"], { error: () => {}, log: () => {} }, { startHost });
      });
      expect(startDevelopmentTuiStartup).toHaveBeenCalledWith(
        expect.objectContaining({ queuedInput: ["Help Alice", "and Bob"] }),
      );
      expect(process.env.EVE_INIT_QUEUED_INPUT).toBeUndefined();
    } finally {
      delete process.env.EVE_INIT_QUEUED_INPUT;
      vi.doUnmock("#cli/dev/tui/startup.js");
      vi.doUnmock("#cli/dev/tui/tui.js");
    }
  });

  it("passes the default extension opt-out to the local server", async () => {
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "existing" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close: async () => {},
    }));

    await runInteractiveDev(["dev", "--no-default-extensions"], { startHost });

    expect(startHost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ developmentExtensions: { enabled: [] } }),
    );
  });

  it("forwards the internal init onboarding handoff to the local TUI", async () => {
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "existing" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close: async () => {},
    }));
    const runDevelopmentTui = await runInteractiveDev(["dev", "--onboard"], { startHost });

    expect(runDevelopmentTui).toHaveBeenCalledWith(expect.objectContaining({ onboard: true }));
  });

  it("rejects the option with explicit --no-ui", async () => {
    await expect(
      runCli(["dev", "--input", "/model", "--no-ui"], {
        error: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("--input requires the interactive UI");
  });
});

describe("eve start schedules", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { argv: ["start", "--no-schedules"], inherited: undefined, schedules: false, reported: true },
    { argv: ["start"], inherited: "1", schedules: true, reported: true },
    { argv: ["start"], inherited: undefined, schedules: true, reported: false },
  ])(
    "passes schedules=$schedules and reports disabled=$reported for $argv with $inherited",
    async ({ argv, inherited, schedules, reported }) => {
      vi.stubEnv("EVE_SCHEDULES_DISABLED", inherited);
      const lines: string[] = [];
      const startProductionHost = vi.fn(async () => ({
        close: async () => {},
        url: "http://127.0.0.1:4321/",
        wait: async () => {},
      }));

      await runCli(
        argv,
        { error: () => {}, log: (line) => lines.push(line) },
        {
          startProductionHost,
        },
      );

      expect(startProductionHost).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ schedules }),
      );
      expect(lines.some((line) => line.includes("schedules disabled"))).toBe(reported);
    },
  );
});

describe("eve remote connect --print", () => {
  afterEach(() => vi.restoreAllMocks());

  function respondWith(events: readonly SessionEvent[]) {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ sessionId: "session_1", deliveryId: "delivery_1" }, { status: 202 }),
      )
      .mockResolvedValueOnce(
        new Response(events.map(encodeTestLine).join(""), {
          headers: { [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION },
        }),
      );
    return fetch;
  }

  const argv = [
    "remote",
    "connect",
    "--url",
    "https://example.com",
    "-H",
    "Authorization: Bearer test",
    "--print",
    "do foo",
  ];

  it("prints only the final assistant text without starting the TUI", async () => {
    const fetch = respondWith(testTurnFacts(0, "done", ["delivery_1"]));
    const output: string[] = [];
    const runDevelopmentTui = vi.fn(async () => {});

    await runCli(
      argv,
      { error: () => {}, log: (line) => output.push(line) },
      { runDevelopmentTui },
    );

    expect(output).toEqual(["done"]);
    expect(runDevelopmentTui).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer test");
  });

  it("fails without printing a partial answer when the agent needs input", async () => {
    respondWith([
      ...testTurnFacts(0, "partial", ["delivery_1"]).slice(0, 6),
      {
        type: "interaction.opened",
        data: {
          interactionId: "approval_1",
          request: { kind: "approval", prompt: "Approve?", options: [{ id: "yes", label: "Yes" }] },
          subject: { turnId: "turn_0" },
        },
      },
      {
        type: "turn.paused",
        data: { turnId: "turn_0", awaiting: [{ interactionId: "approval_1" }] },
      },
      {
        type: "delivery.settled",
        data: { deliveryId: "delivery_1", turnId: "turn_0", outcome: "awaiting-input" },
      },
    ]);
    const output: string[] = [];

    await expect(
      runCli(argv, { error: () => {}, log: (line) => output.push(line) }),
    ).rejects.toThrow(/Session session_1 is waiting for input/);
    expect(output).toEqual([]);
  });

  it("fails without printing a partial answer when the agent needs authorization", async () => {
    respondWith([
      ...testTurnFacts(0, "partial", ["delivery_1"]).slice(0, 6),
      {
        type: "interaction.opened",
        data: {
          interactionId: "sign-in_1",
          request: { kind: "sign-in", prompt: "Sign in to Linear", signIn: { name: "linear" } },
          subject: { turnId: "turn_0" },
        },
      },
      {
        type: "turn.paused",
        data: { turnId: "turn_0", awaiting: [{ interactionId: "sign-in_1" }] },
      },
      {
        type: "delivery.settled",
        data: { deliveryId: "delivery_1", turnId: "turn_0", outcome: "awaiting-input" },
      },
    ]);

    await expect(runCli(argv, { error: () => {}, log: () => {} })).rejects.toThrow(
      /Session session_1 is waiting for authorization/,
    );
  });

  it("reports a failed turn without printing its partial answer", async () => {
    respondWith([
      ...testTurnFacts(0, "partial", ["delivery_1"]).slice(0, -2),
      {
        type: "turn.settled",
        data: {
          turnId: "turn_0",
          outcome: "failed",
          error: { code: "provider_error", message: "Model unavailable" },
        },
      },
      {
        type: "delivery.settled",
        data: { deliveryId: "delivery_1", turnId: "turn_0", outcome: "handled" },
      },
    ]);
    const output: string[] = [];

    await expect(
      runCli(argv, { error: () => {}, log: (line) => output.push(line) }),
    ).rejects.toThrow(/Session session_1 failed: Model unavailable/);
    expect(output).toEqual([]);
  });

  it("reports a cancelled turn without printing its partial answer", async () => {
    respondWith([
      ...testTurnFacts(0, "partial", ["delivery_1"]).slice(0, -2),
      { type: "turn.settled", data: { turnId: "turn_0", outcome: "cancelled", reply: ["part_0"] } },
      {
        type: "delivery.settled",
        data: { deliveryId: "delivery_1", turnId: "turn_0", outcome: "handled" },
      },
    ]);
    const output: string[] = [];

    await expect(
      runCli(argv, { error: () => {}, log: (line) => output.push(line) }),
    ).rejects.toThrow(/Turn in session session_1 was cancelled/);
    expect(output).toEqual([]);
  });

  it("rejects prompts without --print and --input with --print", async () => {
    const logger = { error: () => {}, log: () => {} };
    await expect(
      runCli(
        argv.filter((argument) => argument !== "--print"),
        logger,
      ),
    ).rejects.toThrow(/A prompt requires --print/);
    await expect(runCli([...argv, "--input", "draft"], logger)).rejects.toThrow(
      /--input pre-fills the terminal UI/,
    );
    await expect(runCli(argv.slice(0, -1), logger)).rejects.toThrow(/--print requires a prompt/);
  });
});

describe("eve remote connect", () => {
  it("does not resolve a local application for a remote URL", async () => {
    const resolveProject = vi.fn(async () => resolvedProject("/workspace/weather"));

    await runInteractiveDev(["remote", "connect", "--url", "https://example.com"], {
      resolveApplicationProject: resolveProject,
    });

    expect(resolveProject).not.toHaveBeenCalled();
  });

  it("preserves query parameters on the remote target URL", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://example.com?x-vercel-protection-bypass=secret",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: "remote",
          serverUrl: "https://example.com/?x-vercel-protection-bypass=secret",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("lowers URL userinfo to a Basic authorization header and strips it from the target URL", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://test%40user:p%20ss@example.com",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: {
          Authorization: `Basic ${btoa("test@user:p ss")}`,
        },
        target: {
          kind: "remote",
          serverUrl: "https://example.com/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("prefers explicit authorization headers over URL userinfo", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://user:pass@example.com",
      "-H",
      "Authorization: Bearer explicit-token",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: {
          Authorization: "Bearer explicit-token",
        },
        target: {
          kind: "remote",
          serverUrl: "https://example.com/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("forwards repeatable request headers to the remote TUI", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://example.com",
      "-H",
      "Authorization: Basic dGVzdDpzZWNyZXQ=",
      "--header",
      "X-Tenant: acme",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: {
          Authorization: "Basic dGVzdDpzZWNyZXQ=",
          "X-Tenant": "acme",
        },
        target: {
          kind: "remote",
          serverUrl: "https://example.com/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("rejects malformed request headers", async () => {
    await expect(
      runCli(
        ["remote", "connect", "--url", "https://example.com", "-H", "Authorization"],
        { error: () => {}, log: () => {} },
        { runDevelopmentTui: vi.fn(async () => {}) },
      ),
    ).rejects.toThrow('Expected header in "Name: value" format');
  });

  it("keeps an unverified loopback URL on the remote credential path", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "http://127.0.0.1:2000",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: "remote",
          serverUrl: "http://127.0.0.1:2000/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });

  it("rejects an http:// remote URL up front", async () => {
    await expect(
      runCli(["eval", "--url", "http://my-app.vercel.app"], { error: () => {}, log: () => {} }),
    ).rejects.toThrow(/https/);
  });
});

describe("eve dev --logs", () => {
  it("accepts warn as the initial TUI log mode", async () => {
    const runDevelopmentTui = await runInteractiveDev([
      "remote",
      "connect",
      "--url",
      "https://example.com",
      "--logs",
      "warn",
    ]);

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        logs: "warn",
        target: {
          kind: "remote",
          serverUrl: "https://example.com/",
          workspaceRoot: process.cwd(),
        },
      }),
    );
  });
});

describe("eve acp", () => {
  it("documents the client workspace boundary", async () => {
    const output: string[] = [];

    await runCli(["acp", "--help"], {
      error: (message) => output.push(message),
      log: (message) => output.push(message),
    });

    expect(output.join("\n")).toContain(
      "ACP does not grant the agent access to the client's workspace or terminal.",
    );
  });

  it("starts an isolated local server and hands it to the ACP stdio adapter", async () => {
    const close = vi.fn(async () => {});
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "started" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close,
    }));
    const runAcpServer = vi.fn(async () => {});
    const output: string[] = [];

    await runCli(
      ["acp"],
      { error: (message) => output.push(message), log: (message) => output.push(message) },
      { runAcpServer, startHost },
    );

    expect(startHost).toHaveBeenCalledWith(expect.any(String), {
      existing: "reject",
      host: "127.0.0.1",
      output: "stderr",
      port: 0,
    });
    expect(runAcpServer).toHaveBeenCalledWith({
      eveVersion: expect.any(String),
      serverUrl: "http://127.0.0.1:4321/",
      signal: expect.any(AbortSignal),
      workspaceRoot: "/canonical/app",
    });
    expect(close).toHaveBeenCalledOnce();
    expect(output).toEqual([]);
  });

  it("resolves verified Vercel credentials for a remote ACP agent", async () => {
    const runAcpServer = vi.fn(async () => {});
    const resolveVerifiedRemoteDevelopmentClient = vi.fn(async () => ({
      options: {
        auth: { vercelOidc: { token: "oidc-token" } } as const,
        headers: { "x-vercel-protection-bypass": "bypass" },
        baseUrl: "https://agent.example.com/",
      },
      lastOidcTokenFailure: () => undefined,
    }));

    await runCli(
      ["acp", "--url", "https://agent.example.com", "--scope", "vercel-internal-playground"],
      { error: () => {}, log: () => {} },
      { resolveVerifiedRemoteDevelopmentClient, runAcpServer },
    );

    expect(resolveVerifiedRemoteDevelopmentClient).toHaveBeenCalledWith({
      headers: undefined,
      serverUrl: "https://agent.example.com/",
      signal: expect.any(AbortSignal),
      vercelScope: "vercel-internal-playground",
      workspaceRoot: expect.any(String),
    });
    expect(runAcpServer).toHaveBeenCalledWith({
      auth: { vercelOidc: { token: "oidc-token" } },
      eveVersion: expect.any(String),
      headers: { "x-vercel-protection-bypass": "bypass" },
      serverUrl: "https://agent.example.com/",
      signal: expect.any(AbortSignal),
    });
  });

  it("connects ACP to a remote agent without starting a local server", async () => {
    const startHost = vi.fn();
    const runAcpServer = vi.fn(async () => {});

    await runCli(
      ["acp", "--url", "https://user:pass@example.com", "-H", "X-Tenant: acme"],
      { error: () => {}, log: () => {} },
      { runAcpServer, startHost },
    );

    expect(startHost).not.toHaveBeenCalled();
    expect(runAcpServer).toHaveBeenCalledWith({
      eveVersion: expect.any(String),
      headers: {
        Authorization: `Basic ${btoa("user:pass")}`,
        "X-Tenant": "acme",
      },
      serverUrl: "https://example.com/",
      signal: expect.any(AbortSignal),
    });
  });
});

describe("eve dev boot progress", () => {
  it("leaves the interactive startup banner to the TUI", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "started" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:2000",
      }),
      close: async () => {},
    }));

    await withInteractiveTerminal(() =>
      runCli(["dev"], logger, { runDevelopmentTui: vi.fn(async () => {}), startHost }),
    );

    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("☰eve"));
    expect(logger.log).not.toHaveBeenCalledWith("");
  });

  it("passes one reporter through local startup and clears the row on failure", async () => {
    const writes: string[] = [];
    const close = vi.fn(async () => {});
    let hostReporter: DevelopmentServerOptions["onBootProgress"] = undefined;
    let tuiReporter: RunDevelopmentTuiInput["onBootProgress"] = undefined;
    const startHost = vi.fn((_appRoot: string, options?: DevelopmentServerOptions) => ({
      start: async () => {
        hostReporter = options?.onBootProgress;
        hostReporter?.({ phase: "compiling agent", type: "phase-started" });
        hostReporter?.({ elapsedMs: 1, phase: "compiling agent", type: "phase-finished" });
        return {
          kind: "started" as const,
          appRoot: "/canonical/app",
          url: "http://127.0.0.1:2000",
        };
      },
      close,
    }));
    const runDevelopmentTui = vi.fn(async (input: RunDevelopmentTuiInput) => {
      tuiReporter = input.onBootProgress;
      throw new Error("TUI startup failed");
    });

    await expect(
      withInteractiveTerminal(
        () => runCli(["dev"], { error: () => {}, log: () => {} }, { runDevelopmentTui, startHost }),
        writes,
      ),
    ).rejects.toThrow("TUI startup failed");

    expect(hostReporter).toBeTypeOf("function");
    expect(tuiReporter).toBe(hostReporter);
    expect(writes.join("")).toContain("Starting your agent");
    expect(writes.join("")).not.toContain("compiling agent");
    const screen = new MockScreen({ columns: 80, rows: 10 });
    screen.write(writes.join(""));
    expect(screen.snapshot()).toBe("");
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("eve dev --no-ui ready signal", () => {
  it("prints the ready line last, after the server finished starting", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    let started = false;
    const startHost = vi.fn(() => ({
      start: async () => {
        expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("ready at"));
        started = true;
        return {
          kind: "started" as const,
          appRoot: "/canonical/app",
          url: "http://127.0.0.1:2000",
        };
      },
      close: async () => {},
      wait: async () => {},
    }));

    await runCli(["dev"], logger, { startHost });

    expect(started).toBe(true);
    const lines = logger.log.mock.calls.map(([line]) => stripVTControlCharacters(String(line)));
    expect(lines.at(-1)).toBe("[DEV] ready at http://127.0.0.1:2000");
    expect(lines).toContainEqual(expect.stringContaining("not a TTY"));
  });
});

describe("eve dev local server ownership", () => {
  it("uses the host's canonical root and leaves an attached server running", async () => {
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "existing" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close: async () => {},
    }));
    const runDevelopmentTui = await runInteractiveDev(["dev"], { startHost });

    expect(startHost).toHaveBeenCalledWith(expect.any(String), {
      resume: undefined,
      existing: "attach-if-unconfigured",
      host: undefined,
      onBootProgress: expect.any(Function),
      output: undefined,
      port: undefined,
    });
    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "App",
        target: {
          kind: "local",
          serverUrl: "http://127.0.0.1:4321/",
          workspaceRoot: "/canonical/app",
        },
      }),
    );
  });

  it("closes a server started for the interactive TUI", async () => {
    const close = vi.fn(async () => {});
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "started" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close,
    }));

    await runInteractiveDev(["dev"], { startHost });
    expect(close).toHaveBeenCalledOnce();
  });

  it("awaits the close already started by a TUI stop request", async () => {
    let resolveClose: () => void = () => {};
    const closing = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const close = vi.fn(() => closing);
    const startHost = vi.fn(() => ({
      start: async () => ({
        kind: "started" as const,
        appRoot: "/canonical/app",
        url: "http://127.0.0.1:4321/",
      }),
      close,
    }));
    const runDevelopmentTui = vi.fn(async (input: RunDevelopmentTuiInput) => {
      input.lifecycle?.requestStop();
    });

    let settled = false;
    const run = withInteractiveTerminal(() =>
      runCli(["dev"], { error: () => {}, log: () => {} }, { runDevelopmentTui, startHost }),
    ).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveClose();
    await run;
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("eve build output ownership", () => {
  it("forwards a profile path relative to the application root", async () => {
    const buildHost = vi.fn(async () => "/app/.output");
    const profilePath = ".eve/build-profiles/notes.json";

    await runCli(
      ["build", "--profile", profilePath],
      { error: () => {}, log: () => {} },
      { buildHost },
    );

    expect(buildHost).toHaveBeenCalledWith(process.cwd(), {
      profileOutputPath: resolve(process.cwd(), profilePath),
      skipSandboxPrewarm: false,
      vercelServiceOutput: undefined,
      workspaceMember: false,
    });
  });

  it("resolves the internal service output directory from the build working directory", async () => {
    const buildHost = vi.fn(async () => "/service/.vercel/output");
    const configuredDirectory = ".eve/vercel-services/eve/.vercel/output";
    const configuredHostDirectory = ".vercel/output";
    vi.stubEnv("EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY", configuredDirectory);
    vi.stubEnv("EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY", configuredHostDirectory);

    try {
      await runCli(["build"], { error: () => {}, log: () => {} }, { buildHost });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(buildHost).toHaveBeenCalledWith(process.cwd(), {
      skipSandboxPrewarm: false,
      vercelServiceOutput: {
        hostOutputDirectory: resolve(process.cwd(), configuredHostDirectory),
        serviceOutputDirectory: resolve(process.cwd(), configuredDirectory),
      },
      workspaceMember: false,
    });
  });

  it("rejects an incomplete internal Vercel service output contract", async () => {
    vi.stubEnv("EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY", ".eve/vercel-services/eve/.vercel/output");

    try {
      await expect(
        runCli(["build"], { error: () => {}, log: () => {} }, { buildHost: vi.fn() }),
      ).rejects.toThrow(
        "EVE_INTERNAL_HOST_BUILD_OUTPUT_DIRECTORY and EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY must be set together.",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("resolveDevUiMode", () => {
  it("defaults to the terminal UI in an interactive terminal", () => {
    expect(resolveDevUiMode({ options: {}, interactive: true })).toBe("tui");
  });

  it("forces headless when --no-ui is set", () => {
    expect(resolveDevUiMode({ options: { ui: false }, interactive: true })).toBe("headless");
  });

  it("forces headless in a non-interactive terminal regardless of flags", () => {
    expect(resolveDevUiMode({ options: {}, interactive: false })).toBe("headless");
  });
});

describe("resolveTuiDisplayOptions", () => {
  it("defaults tools and reasoning to auto-collapsed with stderr logs visible", () => {
    expect(resolveTuiDisplayOptions({})).toEqual({
      logs: "error",
      reasoning: "auto-collapsed",
      tools: "auto-collapsed",
    });
  });

  it("omits optional display dimensions that were not provided", () => {
    const resolved = resolveTuiDisplayOptions({ showTools: "full" });
    expect(resolved).not.toHaveProperty("subagents");
    expect(resolved).not.toHaveProperty("contextSize");
    expect(resolved.logs).toBe("error");
  });
});

describe("eve remote connect --session", () => {
  it("forwards --session to the terminal UI and rejects blank IDs or --print", async () => {
    const runDevelopmentTui = vi.fn(async () => {});
    await withInteractiveTerminal(() =>
      runCli(
        ["remote", "connect", "--url", "http://127.0.0.1:3000", "--session", "sess_remote_1"],
        { error: () => {}, log: () => {} },
        { runDevelopmentTui },
      ),
    );
    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        initialSessionId: "sess_remote_1",
        target: expect.objectContaining({
          kind: "remote",
          serverUrl: "http://127.0.0.1:3000/",
        }),
      }),
    );

    await expect(
      runCli(["remote", "connect", "--url", "http://127.0.0.1:3000", "--session", "   "], {
        error: () => {},
        log: () => {},
      }),
    ).rejects.toThrow("Expected a non-empty session ID.");

    await expect(
      runCli(
        [
          "remote",
          "connect",
          "--url",
          "http://127.0.0.1:3000",
          "--session",
          "sess_remote_1",
          "--print",
          "hi",
        ],
        { error: () => {}, log: () => {} },
      ),
    ).rejects.toThrow("--session attaches the terminal UI and cannot be used with --print.");
  });
});

describe("CLI program exitCode contracts", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("leaves process.exitCode unset on --help and --version", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    await runCli(["--help"], logger);
    expect(process.exitCode).toBeUndefined();

    await runCli(["--version"], logger);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    { returned: 0, expected: undefined },
    { returned: 1, expected: 1 },
    { returned: 2, expected: 2 },
  ])(
    "propagates eval command exitCode $returned without calling process.exit",
    async ({ returned, expected }) => {
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      try {
        await runCli(
          ["eval"],
          { error: () => {}, log: () => {} },
          { runEvalCommand: vi.fn(async () => returned) },
        );
        expect(process.exitCode).toBe(expected);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
      }
    },
  );

  it("propagates deploy command failures instead of resolving as success", async () => {
    runDeployCommand.mockRejectedValueOnce(new Error("Vercel deploy failed"));

    await expect(runCli(["deploy"], { error: () => {}, log: () => {} })).rejects.toThrow(
      "Vercel deploy failed",
    );
  });

  it("rejects unknown flags as usage errors", async () => {
    const logger = { error: vi.fn(), log: vi.fn() };
    await expect(runCli(["eval", "--nonexistent-flag"], logger)).rejects.toThrow(
      "unknown option '--nonexistent-flag'",
    );
  });
});
