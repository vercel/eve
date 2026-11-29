import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDevelopmentServer,
  DEV_SERVER_CLOSE_BUDGET_MS,
} from "#cli/dev/local-server-process.js";
import { FORCED_EXIT_BACKSTOP_MS } from "#cli/shutdown.js";
import { CONSOLE_RECORD_PREFIX, setConsoleRecordSubscriber } from "./console-records.js";

const mocks = vi.hoisted(() => ({ fork: vi.fn(), loadEnv: vi.fn() }));
vi.mock("node:child_process", () => ({ fork: mocks.fork }));
vi.mock("#cli/dev/environment.js", () => ({ loadDevelopmentEnvironmentFiles: mocks.loadEnv }));

class FakeChild extends EventEmitter {
  connected = true;
  pid: number | undefined;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly send = vi.fn();
  readonly kill = vi.fn();
  readonly disconnect = vi.fn(() => {
    this.connected = false;
  });
  readonly unref = vi.fn();
}

describe("createDevelopmentServer", () => {
  let child: FakeChild;

  beforeEach(() => {
    child = new FakeChild();
    mocks.fork.mockReturnValue(child);
    mocks.loadEnv.mockResolvedValue(undefined);
  });

  it("finishes the close escalation inside the CLI forced-exit backstop", () => {
    expect(DEV_SERVER_CLOSE_BUDGET_MS).toBeLessThan(FORCED_EXIT_BACKSTOP_MS);
  });

  it("passes development extension selection to the child", async () => {
    const developmentExtensions = { enabled: [] as const };
    const server = createDevelopmentServer("/tmp/app", { developmentExtensions });
    const started = server.start();
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalled());
    expect(mocks.fork).toHaveBeenCalledWith(
      expect.any(String),
      [JSON.stringify({ developmentExtensions })],
      expect.any(Object),
    );
    child.emit("message", {
      type: "started",
      handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
    });
    await started;
    const closing = server.close();
    child.emit("exit", 0, null);
    await closing;
  });

  it("starts and hands cleanup to the child", async () => {
    const server = createDevelopmentServer("/tmp/app", { port: 2000, resume: true });
    const started = server.start();
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalled());
    expect(mocks.fork).toHaveBeenCalledWith(
      expect.any(String),
      [JSON.stringify({ port: 2000, resume: true })],
      expect.any(Object),
    );
    child.emit("message", {
      type: "started",
      handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
    });
    await started;

    const closing = server.close();
    expect(child.send).toHaveBeenCalledWith({ type: "shutdown" });
    child.emit("exit", 0, null);

    await closing;
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it("can route child stdout to stderr for protocol-owning parents", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const server = createDevelopmentServer("/tmp/app", { output: "stderr" });
      const started = server.start();
      await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalled());
      child.stdout.write("server output");
      child.emit("message", {
        type: "started",
        handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
      });
      await started;

      expect(stderr).toHaveBeenCalledWith(expect.any(Buffer));
      expect(stdout).not.toHaveBeenCalled();

      const closing = server.close();
      child.emit("exit", 0, null);
      await closing;
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("preloads severity capture and forwards child warning records without exposing transport framing", async () => {
    const records: unknown[] = [];
    setConsoleRecordSubscriber((record) => records.push(record));
    const server = createDevelopmentServer("/tmp/app");
    try {
      const started = server.start();
      await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalled());
      expect(mocks.fork.mock.calls.at(-1)?.[2].execArgv).toContain("--import");
      child.stderr.write(
        `${CONSOLE_RECORD_PREFIX}${JSON.stringify({ level: "warn", text: "contention\n  step abc" })}\n`,
      );
      child.emit("message", {
        type: "started",
        handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
      });
      await started;
      expect(records).toEqual([{ level: "warn", text: "contention\n  step abc" }]);
      const closing = server.close();
      child.emit("exit", 0, null);
      await closing;
    } finally {
      setConsoleRecordSubscriber(undefined);
    }
  });

  it("escalates when graceful cleanup misses the deadline", async () => {
    vi.useFakeTimers();
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);
      child.emit("message", {
        type: "started",
        handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
      });
      await started;

      const closing = server.close();
      await vi.advanceTimersByTimeAsync(550);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(150);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      child.emit("exit", null, "SIGKILL");

      await closing;
      expect(child.unref).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shuts down the live child after a startup failure message", async () => {
    vi.useFakeTimers();
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);
      child.emit("message", { type: "failed", message: "startup exploded" });
      await expect(started).rejects.toThrow("startup exploded");

      const closing = server.close();
      expect(child.send).toHaveBeenCalledWith({ type: "shutdown" });
      await vi.advanceTimersByTimeAsync(550);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(150);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      await vi.advanceTimersByTimeAsync(100);
      await closing;
      expect(child.unref).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shuts down the live child after a spawn error", async () => {
    vi.useFakeTimers();
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);
      child.emit("error", new Error("spawn failed"));
      await expect(started).rejects.toThrow("spawn failed");

      const closing = server.close();
      expect(child.send).toHaveBeenCalledWith({ type: "shutdown" });
      await vi.advanceTimersByTimeAsync(550);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(150);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      await vi.advanceTimersByTimeAsync(100);
      await closing;
      expect(child.unref).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects startup and settles close when the child exits after the close budget", async () => {
    vi.useFakeTimers();
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);

      const closing = server.close();
      await vi.advanceTimersByTimeAsync(DEV_SERVER_CLOSE_BUDGET_MS);
      await expect(closing).resolves.toBeUndefined();
      await expect(server.close()).resolves.toBeUndefined();

      child.emit("exit", null, "SIGKILL");
      await expect(started).rejects.toThrow(
        "Development server exited during startup (null, SIGKILL).",
      );
      await expect(server.close()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves wait when a running child exits after the close budget", async () => {
    vi.useFakeTimers();
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);
      child.emit("message", {
        type: "started",
        handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
      });
      await started;

      const closing = server.close();
      await vi.advanceTimersByTimeAsync(DEV_SERVER_CLOSE_BUDGET_MS);
      await expect(closing).resolves.toBeUndefined();
      expect(child.unref).toHaveBeenCalledOnce();

      child.emit("exit", null, "SIGKILL");
      await expect(server.wait()).resolves.toBeUndefined();
      await expect(server.close()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates surviving descendants after the server child exits", async () => {
    vi.useFakeTimers();
    child.pid = 4321;
    let groupAlive = true;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      expect(pid).toBe(-4321);
      if (signal === "SIGTERM") groupAlive = false;
      if (signal === 0 && !groupAlive) throw new Error("process group exited");
      return true;
    });
    try {
      const server = createDevelopmentServer("/tmp/app");
      const started = server.start();
      await vi.advanceTimersByTimeAsync(0);
      child.emit("message", {
        type: "started",
        handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
      });
      await started;

      const closing = server.close();
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(550);
      await closing;

      expect(kill).toHaveBeenCalledWith(-4321, "SIGTERM");
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rejects duplicate start calls even while environment loading is still pending", async () => {
    const envLoading = Promise.withResolvers<void>();
    mocks.loadEnv.mockReturnValueOnce(envLoading.promise);
    const server = createDevelopmentServer("/tmp/app");

    const first = server.start();
    await expect(server.start()).rejects.toThrow("DevelopmentServer.start() was already called.");

    const closing = server.close();
    envLoading.resolve();
    await expect(first).rejects.toThrow("Development server closed before startup completed.");
    await closing;
    expect(mocks.fork).not.toHaveBeenCalled();
  });

  it("hands off existing server handles and rejects wait on unexpected running exit", async () => {
    const handedOff = createDevelopmentServer("/tmp/app");
    const startedExisting = handedOff.start();
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledOnce());
    child.emit("message", {
      type: "started",
      handle: { kind: "existing", appRoot: "/tmp/app", url: "http://127.0.0.1:2000" },
    });
    await expect(startedExisting).resolves.toMatchObject({ kind: "existing" });
    expect(child.unref).toHaveBeenCalledOnce();
    child.emit("exit", 0, null);
    await expect(handedOff.wait()).resolves.toBeUndefined();

    const crashedChild = new FakeChild();
    mocks.fork.mockReturnValueOnce(crashedChild);
    const running = createDevelopmentServer("/tmp/app");
    const started = running.start();
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(2));
    crashedChild.emit("message", {
      type: "started",
      handle: { kind: "started", appRoot: "/tmp/app", url: "http://127.0.0.1:2001" },
    });
    await started;
    crashedChild.emit("exit", 1, null);
    await expect(running.wait()).rejects.toThrow("Development server exited unexpectedly");
  });
});
