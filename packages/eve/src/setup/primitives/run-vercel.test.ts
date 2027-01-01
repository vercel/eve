import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, type Stats } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

interface VirtualFsEntry {
  readonly kind: "dir" | "file";
  readonly mode: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly realpath?: string;
}

const { virtualFs } = vi.hoisted(() => ({
  virtualFs: new Map<string, VirtualFsEntry>(),
}));

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const currentUid = () => (typeof process.getuid === "function" ? process.getuid() : 0);
  const currentGid = () => (typeof process.getgid === "function" ? process.getgid() : 0);
  const lookup = (target: unknown): VirtualFsEntry => {
    const key = String(target);
    const entry = virtualFs.get(key);
    if (entry === undefined) {
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
    }
    return entry;
  };
  return {
    ...actual,
    accessSync: (target: Parameters<typeof actual.accessSync>[0]) => {
      lookup(target);
    },
    realpathSync: (target: Parameters<typeof actual.realpathSync>[0]) => {
      const key = String(target);
      const entry = lookup(key);
      return entry.realpath ?? key;
    },
    statSync: (target: Parameters<typeof actual.statSync>[0]) => {
      const entry = lookup(target);
      return {
        isDirectory: () => entry.kind === "dir",
        isFile: () => entry.kind === "file",
        mode: entry.mode,
        uid: entry.uid ?? currentUid(),
        gid: entry.gid ?? currentGid(),
      } as Stats;
    },
  };
});

import {
  captureVercel,
  formatWindowsCmdCommand,
  isTrustedPosixEntry,
  resolveVercelInvocation,
  runVercel,
  runVercelCaptureStdout,
} from "./run-vercel.js";

const mockedSpawn = vi.mocked(spawn);

const TRUSTED_BIN_DIR = process.platform === "win32" ? "C:\\trusted\\bin" : "/trusted/bin";
const TRUSTED_VERCEL_BIN =
  process.platform === "win32" ? "C:\\trusted\\bin\\vercel.CMD" : "/trusted/bin/vercel";

function registerTrustedVercel(dir = TRUSTED_BIN_DIR, exe = TRUSTED_VERCEL_BIN): void {
  virtualFs.set(dir, { kind: "dir", mode: 0o755 });
  virtualFs.set(exe, { kind: "file", mode: 0o755 });
}

type ChildProcessDouble = ChildProcess & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>;
};

function createChildProcess(): ChildProcessDouble {
  const child = new EventEmitter() as ChildProcessDouble;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn((_signal?: NodeJS.Signals | number) => true);
  return child;
}

function mockSpawnReturn(child: ChildProcessDouble): void {
  mockedSpawn.mockReturnValue(child as ReturnType<typeof spawn>);
}

function expectSpawnedVercel(
  args: string[],
  spawnOptions: Record<string, unknown>,
  expectedBin = TRUSTED_VERCEL_BIN,
): void {
  const call = mockedSpawn.mock.calls.at(-1);
  expect(call).toBeDefined();
  const [command, commandArgs, options] = call!;
  expect(options).toEqual(expect.objectContaining(spawnOptions));
  expect(options).not.toHaveProperty("shell");
  if (process.platform === "win32") {
    expect(command).toMatch(/cmd\.exe$/i);
    expect(commandArgs.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(commandArgs[3]).toContain(expectedBin);
    expect(options).toEqual(expect.objectContaining({ windowsVerbatimArguments: true }));
    return;
  }
  expect(command).toBe(expectedBin);
  expect(commandArgs).toEqual(args);
  expect(options).toEqual(expect.objectContaining({ windowsVerbatimArguments: undefined }));
}

beforeEach(() => {
  vi.clearAllMocks();
  virtualFs.clear();
  registerTrustedVercel();
  vi.stubEnv("PATH", TRUSTED_BIN_DIR);
  if (process.platform === "win32") {
    vi.stubEnv("Path", TRUSTED_BIN_DIR);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("resolveVercelInvocation", () => {
  test("wraps Windows PATH Vercel CLI shims via cmd.exe without shell: true", () => {
    const invocation = resolveVercelInvocation("/tmp/eve-agent", ["whoami"], "win32", { PATH: "" });

    expect(invocation.command).toMatch(/cmd\.exe$/i);
    expect(invocation.executable).toBe("vercel");
    expect(invocation.windowsVerbatimArguments).toBe(true);
    expect(invocation.commandArgs).toEqual(["/d", "/s", "/c", '"vercel ^^^"whoami^^^""']);
    expect(invocation).not.toHaveProperty("shell");
  });

  test("escapes Windows cmd metacharacters in user-supplied arguments", () => {
    const invocation = resolveVercelInvocation(
      "/tmp/eve-agent",
      ["link", "--project", "foo&calc|bar", "--name", 'a "b" %TEMP%'],
      "win32",
      { PATH: "" },
    );

    expect(invocation.windowsVerbatimArguments).toBe(true);
    const cmdLine = invocation.commandArgs[3]!;
    expect(cmdLine).not.toMatch(/(?<!\^)[&|%]/);
    expect(cmdLine).toContain("^^^&");
    expect(cmdLine).toContain("^^^|");
    expect(cmdLine).toContain("^^^%");
  });

  test("rejects newline and NUL characters in Windows arguments", () => {
    expect(() =>
      resolveVercelInvocation("/tmp/eve-agent", ["link", "--project", "bad\ncalc"], "win32", {
        PATH: "",
      }),
    ).toThrow("cannot contain newline or NUL characters");
    expect(() =>
      resolveVercelInvocation("/tmp/eve-agent", ["link", "--project", "bad\0calc"], "win32", {
        PATH: "",
      }),
    ).toThrow("cannot contain newline or NUL characters");
  });

  test("quotes spaced Windows shim paths and rejects unsafe shell chars in command targets", () => {
    expect(formatWindowsCmdCommand("C:\\Program Files\\nodejs\\vercel.cmd", ["whoami"])).toBe(
      '""C:\\Program Files\\nodejs\\vercel.cmd" ^^^"whoami^^^""',
    );
    expect(() => formatWindowsCmdCommand('C:\\bad"path\\vercel.cmd', ["whoami"])).toThrow(
      "unsafe Windows shell characters",
    );
    expect(() => formatWindowsCmdCommand("C:\\%TEMP%\\vercel.cmd", ["whoami"])).toThrow(
      "unsafe Windows shell characters",
    );
  });

  test("handles lowercase path/pathext on Windows and rejects drive-relative and UNC paths", () => {
    virtualFs.set("\\drive-relative", { kind: "dir", mode: 0o755 });
    virtualFs.set("\\drive-relative\\vercel.cmd", { kind: "file", mode: 0o755 });
    virtualFs.set("\\\\remote-host\\share", { kind: "dir", mode: 0o755 });
    virtualFs.set("\\\\remote-host\\share\\vercel.cmd", { kind: "file", mode: 0o755 });
    virtualFs.set("C:\\Tools", { kind: "dir", mode: 0o755 });
    virtualFs.set("C:\\Tools\\vercel.cmd", { kind: "file", mode: 0o755 });

    const invocation = resolveVercelInvocation("C:\\repo", ["whoami"], "win32", {
      path: "\\drive-relative;/slash-relative;\\\\remote-host\\share;//remote-host/share;C:\\Tools",
      pathext: ".cmd",
    });

    expect(invocation.executable).toBe("C:\\Tools\\vercel.cmd");
    expect(invocation.windowsVerbatimArguments).toBe(true);
  });

  test("keeps Unix invocation shell-free", () => {
    const invocation = resolveVercelInvocation("/tmp/eve-agent", ["whoami"], "linux", { PATH: "" });

    expect(invocation).toEqual({
      command: "vercel",
      commandArgs: ["whoami"],
      executable: "vercel",
    });
  });

  test("enforces POSIX ownership and group/world-writable trust rules", () => {
    if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return;
    const uid = 1000;
    const gid = 1000;
    const uidSpy = vi.spyOn(process, "getuid").mockReturnValue(uid);
    const gidSpy = vi.spyOn(process, "getgid").mockReturnValue(gid);

    expect(isTrustedPosixEntry({ mode: 0o755, uid, gid }, "linux")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o755, uid: 0, gid: 0 }, "linux")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o775, uid, gid }, "linux")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o775, uid, gid: 0 }, "linux")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o775, uid, gid: 80 }, "darwin")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o775, uid, gid: 80 }, "linux")).toBe(false);
    expect(isTrustedPosixEntry({ mode: 0o777, uid, gid }, "linux")).toBe(false);
    expect(isTrustedPosixEntry({ mode: 0o755, uid: uid + 1, gid }, "linux")).toBe(false);
    expect(isTrustedPosixEntry({ mode: 0o775, uid: 0, gid }, "linux")).toBe(false);
    expect(isTrustedPosixEntry({ mode: 0o775, uid, gid: gid + 1 }, "linux")).toBe(false);

    uidSpy.mockReturnValue(0);
    gidSpy.mockReturnValue(0);
    expect(isTrustedPosixEntry({ mode: 0o775, uid: 0, gid: 0 }, "linux")).toBe(true);
    expect(isTrustedPosixEntry({ mode: 0o775, uid: 0, gid: 1 }, "linux")).toBe(false);
    expect(isTrustedPosixEntry({ mode: 0o755, uid: 1, gid: 0 }, "linux")).toBe(false);
  });

  test("rejects symlinks in a trusted PATH directory that resolve into an untrusted directory", () => {
    if (process.platform === "win32") return;
    virtualFs.set("/untrusted/world", { kind: "dir", mode: 0o777 });
    virtualFs.set("/untrusted/world/bin", { kind: "file", mode: 0o755 });
    virtualFs.set("/trusted/bin/vercel", {
      kind: "file",
      mode: 0o755,
      realpath: "/untrusted/world/bin",
    });

    const invocation = resolveVercelInvocation("/tmp/eve-agent", ["whoami"], "linux", {
      PATH: "/trusted/bin",
    });
    expect(invocation.executable).toBe("vercel");
  });

  test("strips empty, relative, untrusted, and ancestor node_modules/.bin PATH entries from the spawned environment", async () => {
    const delimiter = process.platform === "win32" ? ";" : ":";
    const worldWritableDir =
      process.platform === "win32" ? "\\\\remote-host\\share" : "/tmp/world-writable-bin";
    const ancestorNodeModulesBin =
      process.platform === "win32"
        ? "C:\\repo\\node_modules\\.bin"
        : "/tmp/eve-agent/node_modules/.bin";
    if (process.platform !== "win32") {
      virtualFs.set(worldWritableDir, { kind: "dir", mode: 0o777 });
    }
    virtualFs.set(ancestorNodeModulesBin, { kind: "dir", mode: 0o755 });
    vi.stubEnv(
      "PATH",
      [
        "",
        ".",
        "./node_modules/.bin",
        "node_modules/.bin",
        worldWritableDir,
        ancestorNodeModulesBin,
        TRUSTED_BIN_DIR,
      ].join(delimiter),
    );
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], { cwd: "/tmp/eve-agent" });
    child.emit("close", 0);

    await expect(result).resolves.toEqual({ ok: true, stdout: "" });
    const spawnEnv = (mockedSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    expect(spawnEnv.PATH).toBe(TRUSTED_BIN_DIR);
    if (process.platform === "win32") {
      expect(spawnEnv.NoDefaultCurrentDirectoryInExePath).toBe("1");
      expect(Object.keys(spawnEnv).filter((key) => key.toLowerCase() === "path")).toEqual(["PATH"]);
    }
  });

  test("resolves vercel from extraEnv.PATH and strips untrusted entries before spawning", async () => {
    const delimiter = process.platform === "win32" ? ";" : ":";
    const extraDir = process.platform === "win32" ? "C:\\extra\\bin" : "/extra/bin";
    const extraBin =
      process.platform === "win32" ? "C:\\extra\\bin\\vercel.CMD" : "/extra/bin/vercel";
    registerTrustedVercel(extraDir, extraBin);
    vi.stubEnv("PATH", "");
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], {
      cwd: "/tmp/eve-agent",
      extraEnv: { PATH: [extraDir, ".", ""].join(delimiter) },
    });
    child.emit("close", 0);

    await expect(result).resolves.toEqual({ ok: true, stdout: "" });
    expectSpawnedVercel(["whoami"], { stdio: ["ignore", "pipe", "pipe"] }, extraBin);
    const spawnEnv = (mockedSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
    expect(spawnEnv.PATH).toBe(extraDir);
  });

  test("deduplicates Windows lowercase path keys and sets NoDefaultCurrentDirectoryInExePath on win32", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      virtualFs.set("C:\\Tools", { kind: "dir", mode: 0o755 });
      virtualFs.set("C:\\Tools\\vercel.CMD", { kind: "file", mode: 0o755 });
      vi.stubEnv("PATH", "C:\\ignored");
      const child = createChildProcess();
      mockSpawnReturn(child);

      const result = captureVercel(["whoami"], {
        cwd: "/tmp/eve-agent",
        extraEnv: {
          path: "\\drive-relative;\\\\remote-host\\share;C:\\Tools",
          pathext: ".CMD",
        },
      });
      child.emit("close", 0);

      await expect(result).resolves.toEqual({ ok: true, stdout: "" });
      const spawnEnv = (mockedSpawn.mock.calls[0]![2] as { env: NodeJS.ProcessEnv }).env;
      expect(spawnEnv.PATH).toBe("C:\\Tools");
      expect(spawnEnv.NoDefaultCurrentDirectoryInExePath).toBe("1");
      expect(Object.keys(spawnEnv).filter((key) => key.toLowerCase() === "path")).toEqual(["PATH"]);
    } finally {
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  test("fails fast with ENOENT without spawning when no trusted vercel exists on PATH", async () => {
    vi.stubEnv("PATH", "");
    vi.stubEnv("Path", "");
    const onOutput = vi.fn();

    const result = await captureVercel(["whoami"], { cwd: "/tmp/eve-agent", onOutput });

    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      failure: {
        errno: "ENOENT",
        stdout: "",
        stderr: "",
        message: "Vercel CLI not found. Install with: npm i -g vercel@latest",
      },
    });
    expect(onOutput).toHaveBeenCalledWith({
      stream: "stderr",
      text: "Vercel CLI not found. Install with: npm i -g vercel@latest",
    });
  });

  test("explains skipped project-local node_modules/.bin/vercel when no global vercel is installed", async () => {
    const projectRoot = process.platform === "win32" ? "C:\\repo\\agent" : "/tmp/eve-local-only";
    const localBinDir =
      process.platform === "win32"
        ? "C:\\repo\\agent\\node_modules\\.bin"
        : "/tmp/eve-local-only/node_modules/.bin";
    const localVercelBin =
      process.platform === "win32"
        ? "C:\\repo\\agent\\node_modules\\.bin\\vercel.CMD"
        : "/tmp/eve-local-only/node_modules/.bin/vercel";
    virtualFs.set(localBinDir, { kind: "dir", mode: 0o755 });
    virtualFs.set(localVercelBin, { kind: "file", mode: 0o755 });
    vi.stubEnv("PATH", localBinDir);
    if (process.platform === "win32") {
      vi.stubEnv("Path", localBinDir);
    }
    const onOutput = vi.fn();

    const result = await captureVercel(["whoami"], { cwd: projectRoot, onOutput });

    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.errno).toBe("ENOENT");
      expect(result.failure.message).toContain("node_modules/.bin");
      expect(result.failure.message).toContain("skips");
      expect(result.failure.message).toContain("npm i -g vercel@latest");
      expect(onOutput).toHaveBeenCalledWith({
        stream: "stderr",
        text: result.failure.message,
      });
    }

    vi.stubEnv("PATH", "");
    vi.stubEnv("Path", "");
    const ancestorResult = await captureVercel(["whoami"], {
      cwd: process.platform === "win32" ? "C:\\repo\\agent\\nested" : "/tmp/eve-local-only/nested",
    });
    expect(mockedSpawn).not.toHaveBeenCalled();
    expect(ancestorResult.ok).toBe(false);
    if (!ancestorResult.ok) {
      expect(ancestorResult.failure.errno).toBe("ENOENT");
      expect(ancestorResult.failure.message).toContain("node_modules/.bin");
      expect(ancestorResult.failure.message).toContain("npm i -g vercel@latest");
    }
  });
});

describe("runVercel", () => {
  test("streams command output through a supplied handler", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const onOutput = vi.fn();

    const result = runVercel(["deploy", "--prod"], {
      cwd: "/tmp/eve-agent",
      onOutput,
    });
    child.stdout.emit("data", Buffer.from("Production dep"));
    child.stdout.emit("data", Buffer.from("loyment ready\n"));
    child.stderr.emit("data", Buffer.from("Inspect: https://vercel.example/deployment\n"));
    child.emit("close", 0);

    await expect(result).resolves.toBe(true);
    expectSpawnedVercel(["deploy", "--prod"], { stdio: ["inherit", "pipe", "pipe"] });
    expect(onOutput.mock.calls.map(([line]) => line)).toEqual([
      { stream: "stdout", text: "Production deployment ready" },
      { stream: "stderr", text: "Inspect: https://vercel.example/deployment" },
    ]);
  });

  test("routes an exit diagnostic through the output handler after a failure", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const onOutput = vi.fn();

    const result = runVercel(["deploy", "--prod"], {
      cwd: "/tmp/eve-agent",
      onOutput,
    });
    child.stderr.emit("data", Buffer.from("Build failed\n"));
    child.emit("close", 1);

    await expect(result).resolves.toBe(false);
    expect(onOutput.mock.calls.map(([line]) => line)).toEqual([
      { stream: "stderr", text: "Build failed" },
      { stream: "stderr", text: "vercel deploy --prod exited with code 1." },
    ]);
  });

  test("passes the CLI flag and closes stdin in non-interactive mode", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = runVercel(["deploy", "--prod", "--yes"], {
      cwd: "/tmp/eve-agent",
      nonInteractive: true,
      onOutput: vi.fn(),
    });
    child.emit("close", 0);

    await expect(result).resolves.toBe(true);
    expectSpawnedVercel(["deploy", "--prod", "--yes", "--non-interactive"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  test("writes supplied stdin without exposing it in argv", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const inputChunks: Buffer[] = [];
    child.stdin.on("data", (chunk: Buffer) => inputChunks.push(chunk));

    const result = runVercelCaptureStdout(
      ["connect", "create", "photon", "--data", "@-", "-F", "json"],
      {
        cwd: "/tmp/eve-agent",
        nonInteractive: true,
        stdin: '{"values":[{"value":"secret"}]}',
      },
    );
    child.emit("close", 0);

    await expect(result).resolves.toEqual({ ok: true, stdout: "" });
    expectSpawnedVercel(
      ["connect", "create", "photon", "--data", "@-", "-F", "json", "--non-interactive"],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    expect(Buffer.concat(inputChunks).toString("utf8")).toBe('{"values":[{"value":"secret"}]}');
  });

  test("settles as a failure when the child closes stdin before secrets are written", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const onOutput = vi.fn();

    const result = runVercelCaptureStdout(["connect", "create", "photon", "--data", "@-"], {
      cwd: "/tmp/eve-agent",
      nonInteractive: true,
      stdin: '{"projectSecret":"secret"}',
      onOutput,
    });
    const error: NodeJS.ErrnoException = new Error("write EPIPE");
    error.code = "EPIPE";
    child.stdin.emit("error", error);

    await expect(result).resolves.toEqual({ ok: false, stdout: "" });
    expect(onOutput).toHaveBeenCalledWith({
      stream: "stderr",
      text: "vercel connect create photon --data @- stdin failed: write EPIPE",
    });
  });

  test("passes cancellation to the child and settles without a stale failure line", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const controller = new AbortController();
    const onOutput = vi.fn();

    const result = runVercel(["connect", "create", "slack"], {
      cwd: "/tmp/eve-agent",
      onOutput,
      signal: controller.signal,
    });
    expectSpawnedVercel(["connect", "create", "slack"], { signal: controller.signal });

    controller.abort();
    const error: NodeJS.ErrnoException = new Error("The operation was aborted");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    child.emit("error", error);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    child.emit("close", null);

    await expect(result).resolves.toBe(false);
    expect(onOutput).not.toHaveBeenCalled();
  });
});

describe("timeoutMs", () => {
  test("runVercelCaptureStdout settles as a failure and kills a stalled child", async () => {
    vi.useFakeTimers();
    try {
      const child = createChildProcess();
      mockSpawnReturn(child);
      const onOutput = vi.fn();

      const result = runVercelCaptureStdout(["connect", "create", "slack"], {
        cwd: "/tmp/eve-agent",
        onOutput,
        timeoutMs: 1_000,
      });
      vi.advanceTimersByTime(1_000);

      await expect(result).resolves.toEqual({ ok: false, stdout: "" });
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(onOutput).toHaveBeenCalledWith({
        stream: "stderr",
        text: "vercel connect create slack timed out after 1s and was aborted.",
      });

      vi.advanceTimersByTime(5_000);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");

      child.emit("close", 1);
      expect(onOutput).not.toHaveBeenCalledWith({
        stream: "stderr",
        text: "vercel connect create slack exited with code 1.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("captureVercel reports the timeout as a failure diagnostic, not a success", async () => {
    vi.useFakeTimers();
    try {
      const child = createChildProcess();
      mockSpawnReturn(child);

      const result = captureVercel(["connect", "list", "-F", "json"], {
        cwd: "/tmp/eve-agent",
        timeoutMs: 1_000,
      });
      vi.advanceTimersByTime(1_000);
      child.emit("close", null);

      await expect(result).resolves.toEqual({
        ok: false,
        failure: {
          code: null,
          stdout: "",
          stderr: "",
          message: "vercel connect list -F json timed out after 1s and was aborted.",
        },
      });
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a clean exit before the deadline disarms the kill timer", async () => {
    vi.useFakeTimers();
    try {
      const child = createChildProcess();
      mockSpawnReturn(child);

      const result = runVercel(["connect", "detach", "slack/bot", "--yes"], {
        cwd: "/tmp/eve-agent",
        onOutput: vi.fn(),
        timeoutMs: 1_000,
      });
      child.emit("close", 0);
      vi.advanceTimersByTime(10_000);

      await expect(result).resolves.toBe(true);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("captureVercel", () => {
  test("resolves with stdout on a clean exit", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], { cwd: "/tmp/eve-agent" });
    child.stdout.emit("data", Buffer.from("rconti\n"));
    child.emit("close", 0);

    await expect(result).resolves.toEqual({ ok: true, stdout: "rconti\n" });
  });

  test("spawns from the nearest existing ancestor when cwd does not exist yet", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], { cwd: "/tmp/eve-smoke-missing-xyz/my-agent" });
    child.stdout.emit("data", Buffer.from("rconti\n"));
    child.emit("close", 0);

    await expect(result).resolves.toEqual({ ok: true, stdout: "rconti\n" });
    const firstCall = mockedSpawn.mock.calls[0];
    expect(firstCall).toBeDefined();
    const spawnedCwd = (firstCall![2] as { cwd: string }).cwd;
    expect(spawnedCwd).not.toBe("/tmp/eve-smoke-missing-xyz/my-agent");
    expect(existsSync(spawnedCwd)).toBe(true);
  });

  test("preserves the failure diagnostic even with no output handler", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], { cwd: "/tmp/eve-agent" });
    child.stderr.emit("data", Buffer.from("Error: not authorized\n"));
    child.emit("close", 1);

    await expect(result).resolves.toEqual({
      ok: false,
      failure: {
        code: 1,
        stdout: "",
        stderr: "Error: not authorized\n",
        message: "vercel whoami exited with code 1.",
      },
    });
    expectSpawnedVercel(["whoami"], { stdio: ["ignore", "pipe", "pipe"] });
  });

  test("treats a signal-killed exit as a failure rather than an empty success", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["connect", "list", "-F", "json"], { cwd: "/tmp/eve-agent" });
    child.emit("close", null);

    await expect(result).resolves.toEqual({
      ok: false,
      failure: {
        code: null,
        stdout: "",
        stderr: "",
        message: "vercel connect list -F json was aborted.",
      },
    });
  });

  test("reports a missing CLI as a spawn error", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);

    const result = captureVercel(["whoami"], { cwd: "/tmp/eve-agent" });
    const error: NodeJS.ErrnoException = new Error("spawn vercel ENOENT");
    error.code = "ENOENT";
    child.emit("error", error);

    await expect(result).resolves.toEqual({
      ok: false,
      failure: {
        errno: "ENOENT",
        stdout: "",
        stderr: "",
        message: "Vercel CLI not found. Install with: npm i -g vercel@latest",
      },
    });
  });

  test("routes lookup stderr through the output handler when the lookup fails", async () => {
    const child = createChildProcess();
    mockSpawnReturn(child);
    const onOutput = vi.fn();

    const result = captureVercel(["connect", "list", "-F", "json"], {
      cwd: "/tmp/eve-agent",
      onOutput,
    });
    child.stderr.emit("data", Buffer.from("Connector lookup failed\n"));
    child.emit("close", 1);

    await expect(result).resolves.toEqual({
      ok: false,
      failure: {
        code: 1,
        stdout: "",
        stderr: "Connector lookup failed\n",
        message: "vercel connect list -F json exited with code 1.",
      },
    });
    expectSpawnedVercel(["connect", "list", "-F", "json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(onOutput.mock.calls.map(([line]) => line)).toEqual([
      { stream: "stderr", text: "Connector lookup failed" },
      { stream: "stderr", text: "vercel connect list -F json exited with code 1." },
    ]);
  });
});
