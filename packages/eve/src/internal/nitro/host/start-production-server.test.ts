import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(() => true),
  loadDevelopmentEnvironmentFiles: vi.fn(),
  sleep: vi.fn<(ms: number) => Promise<void> | undefined>(() => undefined),
  spawn: vi.fn(),
}));

vi.mock("node:timers/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...original,
    setTimeout: (ms: number) => mocks.sleep(ms) ?? original.setTimeout(ms),
  };
});

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: mocks.existsSync,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

vi.mock("#internal/development-environment.js", () => ({
  loadDevelopmentEnvironmentFiles: mocks.loadDevelopmentEnvironmentFiles,
}));

function createChildProcess(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  Object.assign(child, {
    exitCode: null,
    killed: false,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      Object.assign(child, {
        exitCode: signal === "SIGKILL" ? 1 : 0,
        killed: true,
      });
      queueMicrotask(() => {
        child.emit("exit", child.exitCode, signal);
      });
      return true;
    }),
    signalCode: null,
    stderr,
    stdout,
  });

  return child;
}

import { WORKFLOW_SHUTDOWN_GRACE_ENV } from "#shared/postgres-chart.js";

describe("startProductionServer", () => {
  const originalFetch = globalThis.fetch;
  const originalPort = process.env.PORT;
  let stdoutWrites: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    stdoutWrites = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutWrites.push(String(chunk));
      return true;
    });
    delete process.env.PORT;
    globalThis.fetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    globalThis.fetch = originalFetch;
    if (originalPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = originalPort;
    }
  });

  it("fails clearly when the built server entry is missing", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    mocks.existsSync.mockReturnValueOnce(false);

    await expect(startProductionServer("/tmp/app")).rejects.toThrow(
      'Missing eve build output at /tmp/app/.output/server/index.mjs. Run "eve build" before "eve start".',
    );

    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("starts the built server with Nitro host and port environment", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    const child = createChildProcess();
    (child.stdout as PassThrough).write("Listening on http://127.0.0.1:4321/\n");
    mocks.spawn.mockReturnValueOnce(child);

    const server = await startProductionServer("/tmp/app", {
      host: "127.0.0.1",
      port: 4321,
    });

    expect(server.url).toBe("http://127.0.0.1:4321/");
    expect(stdoutWrites).toContain("Listening on http://127.0.0.1:4321/\n");
    expect(mocks.loadDevelopmentEnvironmentFiles).toHaveBeenCalledWith("/tmp/app");
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      ["/tmp/app/.output/server/index.mjs"],
      {
        cwd: "/tmp/app",
        env: expect.objectContaining({
          HOST: "127.0.0.1",
          NITRO_HOST: "127.0.0.1",
          NITRO_PORT: "4321",
          PORT: "4321",
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await server.close();

    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("waits the Postgres world's shutdown grace on top of its own before killing the built server", async () => {
    const shutdownGraceMs = 40_000;
    vi.stubEnv(WORKFLOW_SHUTDOWN_GRACE_ENV, String(shutdownGraceMs));
    const { startProductionServer, TERMINATE_GRACE_MS } =
      await import("./start-production-server.js");
    const child = createChildProcess();
    const exit = child.kill;
    child.kill = vi.fn((signal?: NodeJS.Signals | number) =>
      signal === "SIGTERM" ? true : exit(signal),
    );
    (child.stdout as PassThrough).write("Listening on http://127.0.0.1:4321/\n");
    mocks.spawn.mockReturnValueOnce(child);
    const server = await startProductionServer("/tmp/app", {});

    mocks.sleep.mockImplementationOnce(async () => undefined);
    await server.close();

    expect(mocks.sleep).toHaveBeenCalledWith(TERMINATE_GRACE_MS + shutdownGraceMs);
    expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
  });

  it("stops a built server that stays alive after its port turned out to be taken", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const child = createChildProcess();
    (child.stderr as PassThrough).write(
      "[srvx] Failed to start server: Error: listen EADDRINUSE: address already in use 127.0.0.1:4321\n",
    );
    mocks.spawn.mockReturnValueOnce(child);

    await expect(
      startProductionServer("/tmp/app", { host: "127.0.0.1", port: 4321 }),
    ).rejects.toThrow(
      "Port 4321 on 127.0.0.1 is already in use. Another process is listening there; stop it or choose another port with --port or the PORT environment variable.",
    );
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each([
    { schedules: undefined, inherited: undefined, expected: undefined },
    { schedules: false, inherited: undefined, expected: "1" },
    { schedules: undefined, inherited: "true", expected: "true" },
    { schedules: false, inherited: "false", expected: "1" },
  ])(
    "passes EVE_SCHEDULES_DISABLED=$expected for schedules=$schedules over $inherited",
    async ({ schedules, inherited, expected }) => {
      vi.stubEnv("EVE_SCHEDULES_DISABLED", inherited);
      const { startProductionServer } = await import("./start-production-server.js");
      const child = createChildProcess();
      (child.stdout as PassThrough).write("Listening on http://127.0.0.1:4321/\n");
      mocks.spawn.mockReturnValueOnce(child);

      const server = await startProductionServer("/tmp/app", { schedules });
      const spawnOptions = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
      expect(spawnOptions.env.EVE_SCHEDULES_DISABLED).toBe(expected);
      expect(process.env.EVE_SCHEDULES_DISABLED).toBe(inherited);
      await server.close();
    },
  );

  it("keeps inherited variables that change how the built server listens or shuts down out of it", async () => {
    vi.stubEnv("CI", "1");
    vi.stubEnv("NITRO_UNIX_SOCKET", "/tmp/eve.sock");
    vi.stubEnv("SERVER_SHUTDOWN_TIMEOUT", "60");
    vi.stubEnv("TEST", "1");
    const { startProductionServer } = await import("./start-production-server.js");
    const child = createChildProcess();
    (child.stdout as PassThrough).write("Listening on http://127.0.0.1:4321/\n");
    mocks.spawn.mockReturnValueOnce(child);

    const server = await startProductionServer("/tmp/app", { host: "127.0.0.1", port: 4321 });
    const { env } = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect({
      CI: env.CI,
      NITRO_UNIX_SOCKET: env.NITRO_UNIX_SOCKET,
      SERVER_SHUTDOWN_TIMEOUT: env.SERVER_SHUTDOWN_TIMEOUT,
      TEST: env.TEST,
    }).toEqual({});
    await server.close();
  });

  it("uses PORT when no explicit port is provided", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    const child = createChildProcess();
    process.env.PORT = "4567";
    (child.stdout as PassThrough).write("Listening on http://0.0.0.0:4567/\n");
    mocks.spawn.mockReturnValueOnce(child);

    const server = await startProductionServer("/tmp/app");

    expect(server.url).toBe("http://127.0.0.1:4567/");
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({
          NITRO_PORT: "4567",
          PORT: "4567",
        }),
      }),
    );

    await server.close();
  });

  it("resolves port 0 before spawning the built server", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    const child = createChildProcess();
    mocks.spawn.mockImplementationOnce((_command, _args, options) => {
      const port = (options as { env?: NodeJS.ProcessEnv }).env?.PORT;
      (child.stdout as PassThrough).write(`Listening on http://127.0.0.1:${port}/\n`);
      return child;
    });

    const server = await startProductionServer("/tmp/app", {
      host: "127.0.0.1",
      port: 0,
    });
    const spawnOptions = mocks.spawn.mock.calls[0]?.[2] as
      | { env?: Record<string, string | undefined> }
      | undefined;
    const port = spawnOptions?.env?.PORT;

    expect(port).toBeDefined();
    expect(port).not.toBe("0");
    expect(spawnOptions?.env?.NITRO_PORT).toBe(port);
    expect(server.url).toBe(`http://127.0.0.1:${port}/`);

    await server.close();
  });

  it("retries a resolved port that another process claimed before the built server bound it", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const children = [createChildProcess(), createChildProcess()];
    mocks.spawn
      .mockImplementationOnce((_command, _args, options) => {
        const port = (options as { env?: NodeJS.ProcessEnv }).env?.PORT;
        (children[0]!.stderr as PassThrough).write(
          `[srvx] Failed to start server: Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}\n`,
        );
        return children[0]!;
      })
      .mockImplementationOnce((_command, _args, options) => {
        const port = (options as { env?: NodeJS.ProcessEnv }).env?.PORT;
        (children[1]!.stdout as PassThrough).write(`Listening on http://127.0.0.1:${port}/\n`);
        return children[1]!;
      });

    const server = await startProductionServer("/tmp/app", { host: "127.0.0.1", port: 0 });
    const retryPort = (mocks.spawn.mock.calls[1]?.[2] as { env: NodeJS.ProcessEnv }).env.PORT;

    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(server.url).toBe(`http://127.0.0.1:${retryPort}/`);
    expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM");
    expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain(
      "EADDRINUSE",
    );

    await server.close();
  });

  it("reports a taken port once after the last ephemeral attempt", async () => {
    const { startProductionServer } = await import("./start-production-server.js");
    const { BuiltServerPortInUseError } = await import("#shared/built-server-start-failure.js");
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    mocks.spawn.mockImplementation((_command, _args, options) => {
      const child = createChildProcess();
      const port = (options as { env?: NodeJS.ProcessEnv }).env?.PORT;
      (child.stderr as PassThrough).write(
        `[srvx] Failed to start server: Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}\n`,
      );
      return child;
    });

    await expect(
      startProductionServer("/tmp/app", { host: "127.0.0.1", port: 0 }),
    ).rejects.toBeInstanceOf(BuiltServerPortInUseError);
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
    const written = stderrWrite.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(written.match(/EADDRINUSE/g)).toHaveLength(1);
  });
});
