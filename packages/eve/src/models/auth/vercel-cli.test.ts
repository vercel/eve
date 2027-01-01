import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { delimiter, dirname, join, win32 } from "node:path";
const mocks = vi.hoisted(() => ({
  createRequire: vi.fn(),
  execFile: vi.fn(),
  read: vi.fn(),
  realpath: vi.fn(),
  stat: vi.fn(),
  password: vi.fn(),
  entry: vi.fn(),
}));
vi.mock("node:child_process", () => ({
  execFile: mocks.execFile,
}));
vi.mock("node:fs/promises", () => ({
  readFile: mocks.read,
  realpath: mocks.realpath,
  stat: mocks.stat,
}));
vi.mock("node:os", () => ({ homedir: () => "/test/home" }));
vi.mock("node:module", () => ({
  createRequire: (filename: string) => mocks.createRequire(filename),
}));
import {
  readVercelCliConnection,
  readVercelCliToken,
  refreshVercelCliConnection,
} from "./vercel-cli.js";
const base =
  process.platform === "darwin"
    ? "/test/home/Library/Application Support"
    : process.platform === "win32"
      ? (process.env.APPDATA ?? join("/test/home", "AppData", "Roaming"))
      : "/test/home/.local/share";
const configPath = join(base, "com.vercel.cli", "config.json");
const authPath = join(base, "com.vercel.cli", "auth.json");
const cliBinDir = process.platform === "win32" ? "C:\\cli\\bin" : "/cli/bin";
const cliCommand = join(cliBinDir, process.platform === "win32" ? "vercel.cmd" : "vercel");
const resolvedExecutable =
  process.platform === "win32"
    ? "C:\\cli\\node_modules\\vercel\\dist\\index.js"
    : "/cli/node_modules/vercel/dist/index.js";
const trustedKeyringPath =
  process.platform === "win32"
    ? "C:\\cli\\node_modules\\@napi-rs\\keyring\\index.js"
    : "/cli/node_modules/@napi-rs/keyring/index.js";
const vercelPackagePath =
  process.platform === "win32"
    ? "C:\\cli\\node_modules\\vercel\\package.json"
    : "/cli/node_modules/vercel/package.json";
const currentUid = typeof process.getuid === "function" ? process.getuid() : 0;
const currentGid = typeof process.getgid === "function" ? process.getgid() : 0;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("VERCEL_TOKEN", "");
  vi.stubEnv("VERCEL_TOKEN_STORAGE", undefined);
  vi.stubEnv("XDG_DATA_HOME", undefined);
  vi.stubEnv("PATH", cliBinDir);
  mocks.createRequire.mockImplementation(() => {
    const fn = () => ({
      Entry: class {
        constructor(service: string, name: string) {
          mocks.entry(service, name);
        }
        getPassword() {
          return mocks.password();
        }
      },
    });
    fn.resolve = (specifier: string) => {
      if (specifier === "@napi-rs/keyring") return trustedKeyringPath;
      if (specifier === "vercel/package.json") return vercelPackagePath;
      throw Object.assign(new Error(`MODULE_NOT_FOUND: ${specifier}`), {
        code: "MODULE_NOT_FOUND",
      });
    };
    return fn;
  });
  mocks.execFile.mockImplementation(
    (
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      callback(null, { stdout: "", stderr: "" });
    },
  );
  mocks.realpath.mockImplementation(async (target: string) => {
    if (target === cliCommand) return resolvedExecutable;
    if (process.platform === "win32" && target.startsWith(`${cliBinDir}\\vercel.`)) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return target;
  });
  mocks.stat.mockImplementation(async (target: string) => ({
    gid: currentGid,
    isDirectory: () => target !== resolvedExecutable && target !== trustedKeyringPath,
    isFile: () => target === resolvedExecutable || target === trustedKeyringPath,
    mode: 0o755,
    uid: currentUid,
  }));
});
afterEach(() => vi.unstubAllEnvs());
function files(storage: string) {
  mocks.read.mockImplementation(async (path: string) => {
    if (path === configPath) return JSON.stringify({ currentTeam: "team_a", credStorage: storage });
    if (path === authPath)
      return JSON.stringify({ token: "file-token", refreshToken: "never-copy-me" });
    throw new Error("ENOENT");
  });
}
it("reads file credentials and returns no refresh token", async () => {
  files("file");
  expect(await readVercelCliConnection()).toEqual({ token: "file-token", teamId: "team_a" });
  expect(mocks.entry).not.toHaveBeenCalled();
});
it.each(["auto", "keyring"])("reads raw CLI keyring entries in %s mode", async (storage) => {
  files(storage);
  mocks.password.mockReturnValue(
    JSON.stringify({ token: "keyring-token", refreshToken: "never-copy-me" }),
  );
  expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
  expect(mocks.entry).toHaveBeenCalledWith(
    "com.vercel.vercel-cli",
    expect.stringMatching(/^cli:[a-f0-9]{16}$/),
  );
});
it("falls back to file credentials when automatic keyring access is unavailable", async () => {
  files("auto");
  mocks.password.mockImplementation(() => {
    throw new Error("Keyring unavailable");
  });
  expect(await readVercelCliConnection()).toEqual({ token: "file-token", teamId: "team_a" });
});
it("does not guess a team when the CLI has no selection", async () => {
  mocks.read.mockResolvedValue("{}");
  expect(await readVercelCliConnection()).toBeUndefined();
});
it("reads personal-scope file credentials without a selected team", async () => {
  mocks.read.mockImplementation(async (path: string) => {
    if (path === configPath) return JSON.stringify({ credStorage: "file" });
    if (path === authPath) return JSON.stringify({ token: "personal-token" });
    throw new Error("ENOENT");
  });
  expect(await readVercelCliConnection()).toBeUndefined();
  expect(await readVercelCliToken()).toBe("personal-token");
});
it("uses VERCEL_TOKEN without CLI configuration", async () => {
  mocks.read.mockRejectedValue(new Error("ENOENT"));
  vi.stubEnv("VERCEL_TOKEN", "env-token");
  expect(await readVercelCliToken()).toBe("env-token");
});

it("skips empty and relative PATH entries before loading keyring", async () => {
  files("keyring");
  mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
  vi.stubEnv("PATH", ["", ".", "./bin", "relative/bin"].join(delimiter));

  expect(await readVercelCliConnection()).toBeUndefined();
  expect(mocks.realpath).not.toHaveBeenCalled();
  expect(mocks.entry).not.toHaveBeenCalled();

  vi.stubEnv("PATH", ["", ".", "relative/bin", cliBinDir].join(delimiter));
  expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
  if (process.platform !== "win32") {
    expect(mocks.realpath).toHaveBeenCalledTimes(2);
    expect(mocks.realpath).toHaveBeenNthCalledWith(1, cliCommand);
    expect(mocks.realpath).toHaveBeenNthCalledWith(2, trustedKeyringPath);
  } else {
    expect(mocks.realpath).toHaveBeenCalledWith(cliCommand);
    expect(mocks.realpath).toHaveBeenCalledWith(trustedKeyringPath);
  }
});

it.skipIf(process.platform === "win32")(
  "allows user-private-group 0o775/0o664 owned by the current user and root-owned 0o755 on POSIX",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));

    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== resolvedExecutable && target !== trustedKeyringPath,
      isFile: () => target === resolvedExecutable || target === trustedKeyringPath,
      mode: target === resolvedExecutable || target === trustedKeyringPath ? 0o664 : 0o775,
      uid: currentUid,
    }));
    expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
    expect(mocks.entry).toHaveBeenCalledTimes(1);

    mocks.entry.mockClear();
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: 0,
      isDirectory: () => target !== resolvedExecutable && target !== trustedKeyringPath,
      isFile: () => target === resolvedExecutable || target === trustedKeyringPath,
      mode: 0o755,
      uid: 0,
    }));
    expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
    expect(mocks.entry).toHaveBeenCalledTimes(1);

    if (process.platform === "darwin") {
      mocks.entry.mockClear();
      mocks.stat.mockImplementation(async (target: string) => ({
        gid: 80,
        isDirectory: () => target !== resolvedExecutable && target !== trustedKeyringPath,
        isFile: () => target === resolvedExecutable || target === trustedKeyringPath,
        mode: 0o775,
        uid: currentUid,
      }));
      expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
      expect(mocks.entry).toHaveBeenCalledTimes(1);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "rejects world-writable, shared-group-writable, foreign-owned, and world-writable PATH symlink entries on POSIX",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const foreignUid = currentUid + 1;
    const sharedGid = currentGid + 1 === 80 ? 81 : currentGid + 1;

    for (const entry of [
      { dirMode: 0o777, execMode: 0o755, gid: currentGid, uid: currentUid },
      { dirMode: 0o755, execMode: 0o777, gid: currentGid, uid: currentUid },
      { dirMode: 0o775, execMode: 0o755, gid: sharedGid, uid: currentUid },
      { dirMode: 0o755, execMode: 0o664, gid: sharedGid, uid: currentUid },
      { dirMode: 0o755, execMode: 0o755, gid: currentGid, uid: foreignUid },
    ]) {
      mocks.entry.mockClear();
      mocks.stat.mockImplementation(async (target: string) => ({
        gid:
          target === dirname(resolvedExecutable) || target === resolvedExecutable
            ? entry.gid
            : currentGid,
        isDirectory: () => target !== resolvedExecutable && target !== trustedKeyringPath,
        isFile: () => target === resolvedExecutable || target === trustedKeyringPath,
        mode:
          target === dirname(resolvedExecutable)
            ? entry.dirMode
            : target === resolvedExecutable
              ? entry.execMode
              : 0o755,
        uid:
          target === dirname(resolvedExecutable) || target === resolvedExecutable
            ? entry.uid
            : currentUid,
      }));
      expect(await readVercelCliConnection()).toBeUndefined();
      expect(mocks.entry).not.toHaveBeenCalled();
    }

    mocks.entry.mockClear();
    vi.stubEnv("PATH", "/tmp");
    const untrustedExec = "/tmp/untrusted-755-dir/custom.js";
    mocks.realpath.mockResolvedValue(untrustedExec);
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== untrustedExec,
      isFile: () => target === untrustedExec,
      mode: target === "/tmp" ? 0o1777 : 0o755,
      uid: target === "/tmp" || target === "/" ? 0 : currentUid,
    }));
    expect(await readVercelCliConnection()).toBeUndefined();
    expect(mocks.entry).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === "win32")(
  "skips user-owned 0o755 node_modules/.bin and cwd PATH entries for both keyring reads and CLI refresh",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const localDirs = [
      "/repo/node_modules/.bin",
      "/repo/node_modules/.bin/sub",
      "/repo/a/../node_modules/.bin",
      process.cwd(),
    ];
    const localExec = "/repo/node_modules/vercel/dist/local.js";
    vi.stubEnv("PATH", localDirs.join(delimiter));
    mocks.realpath.mockResolvedValue(localExec);
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== localExec,
      isFile: () => target === localExec,
      mode: 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toBeUndefined();
    expect(mocks.realpath).not.toHaveBeenCalled();
    expect(mocks.entry).not.toHaveBeenCalled();

    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.realpath).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();

    vi.stubEnv("PATH", "/cli/bin");
    const realpathInsideNodeModulesBin = "/repo/node_modules/.bin/vercel";
    mocks.realpath.mockResolvedValue(realpathInsideNodeModulesBin);
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== realpathInsideNodeModulesBin,
      isFile: () => target === realpathInsideNodeModulesBin,
      mode: 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toBeUndefined();
    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.entry).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === "win32")(
  "allows legitimate global /opt/homebrew/bin/vercel symlinking into lib/node_modules/vercel while skipping preceding node_modules/.bin",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const homebrewBin = "/opt/homebrew/bin";
    const homebrewCommand = join(homebrewBin, "vercel");
    const homebrewTarget = "/opt/homebrew/lib/node_modules/vercel/dist/vc.js";
    const localBin = "/repo/node_modules/.bin";
    const localTarget = "/repo/node_modules/vercel/dist/local.js";
    vi.stubEnv("PATH", [localBin, homebrewBin].join(delimiter));
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === homebrewCommand) return homebrewTarget;
      if (target === homebrewBin || target === trustedKeyringPath) return target;
      if (target === join(localBin, "vercel")) return localTarget;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () =>
        target !== homebrewTarget && target !== localTarget && target !== trustedKeyringPath,
      isFile: () =>
        target === homebrewTarget || target === localTarget || target === trustedKeyringPath,
      mode: 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
    expect(mocks.realpath).toHaveBeenCalledTimes(2);
    expect(mocks.realpath).toHaveBeenNthCalledWith(1, homebrewCommand);
    expect(mocks.realpath).toHaveBeenNthCalledWith(2, trustedKeyringPath);

    mocks.realpath.mockClear();
    await refreshVercelCliConnection();
    expect(mocks.realpath).toHaveBeenCalledTimes(2);
    expect(mocks.realpath).toHaveBeenNthCalledWith(1, homebrewCommand);
    expect(mocks.realpath).toHaveBeenNthCalledWith(2, homebrewBin);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number; windowsHide?: boolean },
    ];
    expect(file).toBe(homebrewCommand);
    expect(args).toEqual(["whoami"]);
    expect(options.env?.PATH).toBe(homebrewBin);
  },
);

it.skipIf(process.platform === "win32")(
  "refreshVercelCliConnection executes the resolved trusted binary with sanitized PATH and fails cleanly without one",
  async () => {
    const homebrewBin = "/opt/homebrew/bin";
    const homebrewCommand = join(homebrewBin, "vercel");
    const homebrewTarget = "/opt/homebrew/lib/node_modules/vercel/dist/vc.js";
    vi.stubEnv(
      "PATH",
      [
        "",
        ".",
        "./bin",
        process.cwd(),
        "/repo/node_modules/.bin",
        "/tmp",
        "/usr/bin",
        homebrewBin,
      ].join(delimiter),
    );
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === homebrewCommand) return homebrewTarget;
      if (target === "/tmp" || target === "/usr/bin" || target === homebrewBin) return target;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mocks.stat.mockImplementation(async (target: string) => {
      if (target === "/tmp") {
        return {
          gid: 0,
          isDirectory: () => true,
          isFile: () => false,
          mode: 0o1777,
          uid: 0,
        };
      }
      if (target === "/usr/bin" || target === "/usr" || target === "/") {
        return {
          gid: 0,
          isDirectory: () => true,
          isFile: () => false,
          mode: 0o755,
          uid: 0,
        };
      }
      return {
        gid: currentGid,
        isDirectory: () => target !== homebrewTarget,
        isFile: () => target === homebrewTarget,
        mode: 0o755,
        uid: currentUid,
      };
    });

    await refreshVercelCliConnection();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number; windowsHide?: boolean },
    ];
    expect(file).toBe(homebrewCommand);
    expect(file).not.toBe("vercel");
    expect(args).toEqual(["whoami"]);
    expect(options.env?.PATH).toBe(["/usr/bin", homebrewBin].join(delimiter));
    expect(options.timeout).toBe(15_000);
    expect(options.maxBuffer).toBe(65_536);
    expect(options.windowsHide).toBe(true);

    mocks.execFile.mockClear();
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null) => void,
      ) => {
        callback(new Error("expired"));
      },
    );
    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );

    mocks.execFile.mockClear();
    vi.stubEnv("PATH", ["", ".", "/repo/node_modules/.bin", "/tmp"].join(delimiter));
    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  },
);

it("explains when refreshVercelCliConnection skips a project-local node_modules/.bin/vercel", async () => {
  const localBinDir =
    process.platform === "win32" ? "C:\\repo\\node_modules\\.bin" : "/repo/node_modules/.bin";
  const binaryName = process.platform === "win32" ? "vercel.cmd" : "vercel";
  const localVercelBin = join(localBinDir, binaryName);
  vi.stubEnv("PATH", localBinDir);
  if (process.platform === "win32") {
    vi.stubEnv("Path", localBinDir);
  }
  mocks.stat.mockImplementation(async (target: string) => {
    if (target === localVercelBin) {
      return {
        gid: currentGid,
        isDirectory: () => false,
        isFile: () => true,
        mode: 0o755,
        uid: currentUid,
      };
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });

  await expect(refreshVercelCliConnection()).rejects.toThrow(
    /Skipped project-local Vercel CLI in node_modules\/\.bin.*npm i -g vercel@latest/u,
  );
  expect(mocks.realpath).not.toHaveBeenCalled();
  expect(mocks.execFile).not.toHaveBeenCalled();

  const ancestorLocalVercel = join(process.cwd(), "node_modules", ".bin", binaryName);
  vi.stubEnv("PATH", "");
  if (process.platform === "win32") {
    vi.stubEnv("Path", "");
  }
  mocks.stat.mockImplementation(async (target: string) => {
    if (target === ancestorLocalVercel) {
      return {
        gid: currentGid,
        isDirectory: () => false,
        isFile: () => true,
        mode: 0o755,
        uid: currentUid,
      };
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });

  await expect(refreshVercelCliConnection()).rejects.toThrow(
    /Vercel CLI access expired\. Run \/login to reconnect\..*node_modules\/\.bin.*npm i -g vercel@latest/u,
  );
  expect(mocks.execFile).not.toHaveBeenCalled();

  mocks.stat.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  await expect(refreshVercelCliConnection()).rejects.toThrow(
    /^Vercel CLI access expired\. Run \/login to reconnect\.$/u,
  );
});

it("rejects Windows drive-relative and UNC PATH entries, reads Path case-insensitively, and sets NoDefaultCurrentDirectoryInExePath", async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try {
    const trustedWinBin = "C:\\Program Files\\vercel";
    const expectedCommand = win32.join(trustedWinBin, "vercel.cmd");
    const winTarget = "C:\\Program Files\\vercel\\node_modules\\vercel\\dist\\vc.js";
    vi.stubEnv("ComSpec", "C:\\Windows\\System32\\cmd.exe");
    vi.stubEnv("PATH", undefined);
    vi.stubEnv(
      "Path",
      [
        "\\foo",
        "C:relative",
        "\\\\remote-host\\share",
        "//remote-host/share",
        "C:\\repo\\node_modules\\.bin",
        "C:\\repo\\a\\..\\node_modules\\.bin",
        trustedWinBin,
      ].join(win32.delimiter),
    );
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === expectedCommand) return winTarget;
      if (target === trustedWinBin) return trustedWinBin;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await refreshVercelCliConnection();
    expect(
      mocks.realpath.mock.calls.every(([target]) => String(target).startsWith(trustedWinBin)),
    ).toBe(true);
    expect(mocks.realpath).toHaveBeenCalledWith(expectedCommand);
    expect(mocks.realpath).toHaveBeenCalledWith(trustedWinBin);
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean },
    ];
    expect(file).toMatch(/cmd\.exe$/iu);
    expect(args).toEqual([
      "/d",
      "/s",
      "/c",
      '""C:\\Program Files\\vercel\\vercel.cmd" ^^^"whoami^^^""',
    ]);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(options.env?.PATH).toBe(trustedWinBin);
    expect(options.env?.Path).toBeUndefined();
    expect(options.env?.NoDefaultCurrentDirectoryInExePath).toBe("1");

    mocks.execFile.mockClear();
    const expectedExe = win32.join(trustedWinBin, "vercel.exe");
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === expectedExe) return expectedExe;
      if (target === trustedWinBin) return trustedWinBin;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await refreshVercelCliConnection();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [exeFile, exeArgs, exeOptions] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean },
    ];
    expect(exeFile).toBe(expectedExe);
    expect(exeArgs).toEqual(["whoami"]);
    expect(exeOptions.windowsVerbatimArguments).toBeUndefined();

    mocks.execFile.mockClear();
    vi.stubEnv("ComSpec", "");
    vi.stubEnv("SystemRoot", "");
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === expectedCommand) return winTarget;
      if (target === trustedWinBin) return trustedWinBin;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});

it("does not stat Windows UNC or relative node_modules/.bin PATH entries when checking for skipped local CLIs", async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("\\\\remote-host\\share\\repo");
  try {
    vi.stubEnv("PATH", undefined);
    vi.stubEnv(
      "Path",
      [
        "\\\\remote-host.example\\share\\node_modules\\.bin",
        "//remote-host.example/share/node_modules/.bin",
        ".\\node_modules\\.bin",
        "C:node_modules\\.bin",
      ].join(win32.delimiter),
    );
    mocks.stat.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

    await expect(refreshVercelCliConnection()).rejects.toThrow(
      /^Vercel CLI access expired\. Run \/login to reconnect\.$/u,
    );
    expect(mocks.stat).not.toHaveBeenCalled();
  } finally {
    cwdSpy.mockRestore();
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});

it.skipIf(process.platform === "win32")(
  "rejects cwd subdirectories on PATH even after an earlier global shim whose keyring fails",
  async () => {
    files("keyring");
    const globalBin = "/opt/homebrew/bin";
    const globalCommand = join(globalBin, "vercel");
    const globalTarget = "/opt/homebrew/lib/node_modules/vercel/dist/vc.js";
    const cwdBin = join(process.cwd(), "bin");
    const cwdNestedBin = join(process.cwd(), "tools", "shims");
    const cwdCommand = join(cwdBin, "vercel");
    const cwdNestedCommand = join(cwdNestedBin, "vercel");

    vi.stubEnv("PATH", [globalBin, cwdBin, cwdNestedBin].join(delimiter));
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === globalCommand) return globalTarget;
      if (target === globalBin || target === trustedKeyringPath) return target;
      throw new Error(`unexpected realpath(${target})`);
    });
    mocks.stat.mockImplementation(async (target: string) => {
      if (target === cwdBin || target === cwdNestedBin) {
        throw new Error(`unexpected stat(${target})`);
      }
      return {
        gid: currentGid,
        isDirectory: () => target !== globalTarget && target !== trustedKeyringPath,
        isFile: () => target === globalTarget || target === trustedKeyringPath,
        mode: 0o755,
        uid: currentUid,
      };
    });
    const requireCalls: string[] = [];
    mocks.createRequire.mockImplementation((filename: string) => {
      requireCalls.push(filename);
      const fn = () => {
        throw new Error("keyring unavailable in global shim");
      };
      fn.resolve = (specifier: string) => {
        if (specifier === "@napi-rs/keyring") return trustedKeyringPath;
        throw Object.assign(new Error(`MODULE_NOT_FOUND: ${specifier}`), {
          code: "MODULE_NOT_FOUND",
        });
      };
      return fn;
    });

    expect(await readVercelCliConnection()).toBeUndefined();
    expect(mocks.realpath).toHaveBeenCalledTimes(2);
    expect(mocks.realpath).toHaveBeenNthCalledWith(1, globalCommand);
    expect(mocks.realpath).toHaveBeenNthCalledWith(2, trustedKeyringPath);
    expect(mocks.realpath).not.toHaveBeenCalledWith(cwdCommand);
    expect(mocks.realpath).not.toHaveBeenCalledWith(cwdNestedCommand);
    expect(mocks.stat).not.toHaveBeenCalledWith(cwdBin);
    expect(mocks.stat).not.toHaveBeenCalledWith(cwdNestedBin);
    expect(requireCalls).toEqual([globalTarget]);

    await refreshVercelCliConnection();
    const [, , options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(options.env?.PATH).toBe(globalBin);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects global PATH symlinks whose realpath resolves inside cwd",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const globalBin = "/usr/local/bin";
    const symlinkCommand = join(globalBin, "vercel");
    const cwdTarget = join(process.cwd(), "local", "vercel");

    vi.stubEnv("PATH", globalBin);
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === symlinkCommand) return cwdTarget;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== cwdTarget,
      isFile: () => target === cwdTarget,
      mode: 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toBeUndefined();
    expect(mocks.createRequire).not.toHaveBeenCalled();
    expect(mocks.entry).not.toHaveBeenCalled();

    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform === "win32")(
  "rejects @napi-rs/keyring resolved inside cwd or untrusted locations before calling require",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const cwdKeyring = join(process.cwd(), "node_modules", "@napi-rs", "keyring", "index.js");
    const binKeyring = "/opt/global/node_modules/.bin/keyring/index.js";
    const worldWritableKeyring = "/tmp/untrusted-keyring/index.js";
    const trustedKeyring = "/cli/node_modules/@napi-rs/keyring/index.js";

    const createMockRequire = (
      resolvedKeyringPath: string,
      loadSpy: (specifier: string) => void,
    ) => {
      const fn = (specifier: string) => {
        loadSpy(specifier);
        return {
          Entry: class {
            constructor(service: string, name: string) {
              mocks.entry(service, name);
            }
            getPassword() {
              return mocks.password();
            }
          },
        };
      };
      fn.resolve = (specifier: string) => {
        if (specifier === "@napi-rs/keyring") return resolvedKeyringPath;
        throw Object.assign(new Error(`MODULE_NOT_FOUND: ${specifier}`), {
          code: "MODULE_NOT_FOUND",
        });
      };
      return fn;
    };

    for (const untrustedTarget of [cwdKeyring, binKeyring, worldWritableKeyring]) {
      const loadSpy = vi.fn();
      mocks.entry.mockClear();
      mocks.createRequire.mockImplementation(() => createMockRequire(untrustedTarget, loadSpy));
      mocks.realpath.mockImplementation(async (target: string) => {
        if (target === join(cliBinDir, "vercel")) return resolvedExecutable;
        return target;
      });
      mocks.stat.mockImplementation(async (target: string) => ({
        gid: currentGid,
        isDirectory: () => target !== resolvedExecutable && target !== untrustedTarget,
        isFile: () => target === resolvedExecutable || target === untrustedTarget,
        mode:
          target === worldWritableKeyring || target === dirname(worldWritableKeyring)
            ? 0o777
            : 0o755,
        uid: currentUid,
      }));

      expect(await readVercelCliConnection()).toBeUndefined();
      expect(loadSpy).not.toHaveBeenCalled();
      expect(mocks.entry).not.toHaveBeenCalled();
    }

    const trustedLoadSpy = vi.fn();
    mocks.entry.mockClear();
    mocks.createRequire.mockImplementation(() => createMockRequire(trustedKeyring, trustedLoadSpy));
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === join(cliBinDir, "vercel")) return resolvedExecutable;
      return target;
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== resolvedExecutable && target !== trustedKeyring,
      isFile: () => target === resolvedExecutable || target === trustedKeyring,
      mode: 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
    expect(trustedLoadSpy).toHaveBeenCalledWith("@napi-rs/keyring");
    expect(mocks.entry).toHaveBeenCalledTimes(1);
  },
);

it.skipIf(process.platform === "win32")(
  "allows global PATH directories when cwd is the filesystem root while still blocking root itself",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/");
    try {
      vi.stubEnv("PATH", ["/", cliBinDir].join(delimiter));
      mocks.realpath.mockImplementation(async (target: string) => {
        if (target === join(cliBinDir, "vercel")) return resolvedExecutable;
        if (target === trustedKeyringPath) return trustedKeyringPath;
        throw new Error(`unexpected realpath(${target})`);
      });
      expect(await readVercelCliConnection()).toEqual({ token: "keyring-token", teamId: "team_a" });
      expect(mocks.realpath).toHaveBeenCalledTimes(2);
      expect(mocks.realpath).toHaveBeenNthCalledWith(1, join(cliBinDir, "vercel"));
      expect(mocks.realpath).toHaveBeenNthCalledWith(2, trustedKeyringPath);
    } finally {
      cwdSpy.mockRestore();
    }
  },
);

it("fails closed when cliRequire has no resolve function", async () => {
  files("keyring");
  mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
  const loadSpy = vi.fn();
  mocks.createRequire.mockImplementation(() => (specifier: string) => {
    loadSpy(specifier);
    return {
      Entry: class {
        constructor(service: string, name: string) {
          mocks.entry(service, name);
        }
        getPassword() {
          return mocks.password();
        }
      },
    };
  });

  expect(await readVercelCliConnection()).toBeUndefined();
  expect(loadSpy).not.toHaveBeenCalled();
  expect(mocks.entry).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
  "strips symlinked PATH directories resolving into cwd, node_modules/.bin, or missing targets during CLI refresh",
  async () => {
    const trustedBin = "/opt/homebrew/bin";
    const trustedCommand = join(trustedBin, "vercel");
    const trustedTarget = "/opt/homebrew/lib/node_modules/vercel/dist/vc.js";
    const symlinkToCwd = "/tmp/local-repo/bin";
    const symlinkToNodeModulesBin = "/opt/tools/link-bin";
    const brokenSymlinkDir = "/opt/tools/missing-bin";
    const cwdBinTarget = join(process.cwd(), "bin");

    vi.stubEnv(
      "PATH",
      [symlinkToCwd, symlinkToNodeModulesBin, brokenSymlinkDir, trustedBin].join(delimiter),
    );
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === trustedCommand) return trustedTarget;
      if (target === trustedBin) return trustedBin;
      if (target === symlinkToCwd) return cwdBinTarget;
      if (target === symlinkToNodeModulesBin) return "/repo/node_modules/.bin";
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== trustedTarget,
      isFile: () => target === trustedTarget,
      mode: 0o755,
      uid: currentUid,
    }));

    await refreshVercelCliConnection();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [, , options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(options.env?.PATH).toBe(trustedBin);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects PATH executables, sanitized PATH dirs, and keyring modules beneath a world-writable ancestor",
  async () => {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const ancestorUntrustedBin = "/shared-777/pkg/bin";
    const ancestorUntrustedCommand = join(ancestorUntrustedBin, "vercel");
    const ancestorUntrustedTarget = "/shared-777/pkg/node_modules/vercel/dist/vc.js";
    const trustedBin = "/opt/homebrew/bin";
    const trustedCommand = join(trustedBin, "vercel");
    const trustedTarget = "/opt/homebrew/lib/node_modules/vercel/dist/vc.js";
    const untrustedKeyring = "/shared-777/pkg/keyring/index.js";

    vi.stubEnv("PATH", ancestorUntrustedBin);
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === ancestorUntrustedCommand) return ancestorUntrustedTarget;
      return target;
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () => target !== ancestorUntrustedTarget && target !== untrustedKeyring,
      isFile: () => target === ancestorUntrustedTarget || target === untrustedKeyring,
      mode: target === "/shared-777" ? 0o777 : 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toBeUndefined();
    expect(mocks.entry).not.toHaveBeenCalled();
    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();

    const loadSpy = vi.fn();
    mocks.createRequire.mockImplementation(() => {
      const fn = (specifier: string) => {
        loadSpy(specifier);
        return {
          Entry: class {
            constructor(service: string, name: string) {
              mocks.entry(service, name);
            }
            getPassword() {
              return mocks.password();
            }
          },
        };
      };
      fn.resolve = (specifier: string) => {
        if (specifier === "@napi-rs/keyring") return untrustedKeyring;
        throw Object.assign(new Error(`MODULE_NOT_FOUND: ${specifier}`), {
          code: "MODULE_NOT_FOUND",
        });
      };
      return fn;
    });
    vi.stubEnv("PATH", [ancestorUntrustedBin, trustedBin].join(delimiter));
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === ancestorUntrustedCommand) return ancestorUntrustedTarget;
      if (target === trustedCommand) return trustedTarget;
      return target;
    });
    mocks.stat.mockImplementation(async (target: string) => ({
      gid: currentGid,
      isDirectory: () =>
        target !== ancestorUntrustedTarget &&
        target !== trustedTarget &&
        target !== untrustedKeyring,
      isFile: () =>
        target === ancestorUntrustedTarget ||
        target === trustedTarget ||
        target === untrustedKeyring,
      mode: target === "/shared-777" ? 0o777 : 0o755,
      uid: currentUid,
    }));

    expect(await readVercelCliConnection()).toBeUndefined();
    expect(loadSpy).not.toHaveBeenCalled();

    await refreshVercelCliConnection();
    const [, , options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(options.env?.PATH).toBe(trustedBin);
  },
);

it("rejects Windows UNC resolved executables, PATH symlinks, and keyring modules while unquoting trusted PATH entries", async () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try {
    files("keyring");
    mocks.password.mockReturnValue(JSON.stringify({ token: "keyring-token" }));
    const winBin = "C:\\Program Files\\vercel";
    const winCommand = win32.join(winBin, "vercel.cmd");
    const winTarget = "C:\\Program Files\\vercel\\node_modules\\vercel\\dist\\vc.js";
    const winSymlinkToUncBin = "C:\\Tools\\unc-bin";
    const uncExecTarget = "\\\\remote-host\\share\\vercel\\vc.js";
    const uncKeyringPath = "\\\\remote-host\\share\\keyring\\index.js";
    const localKeyringSymlink =
      "C:\\Program Files\\vercel\\node_modules\\@napi-rs\\keyring\\index.js";

    vi.stubEnv("ComSpec", "C:\\Windows\\System32\\cmd.exe");
    vi.stubEnv("PATH", undefined);
    vi.stubEnv("Path", `"${winBin}"`);
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === winCommand) return uncExecTarget;
      if (target === winBin) return winBin;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await expect(refreshVercelCliConnection()).rejects.toThrow(
      "Vercel CLI access expired. Run /login to reconnect.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();

    vi.stubEnv("Path", [`"${winBin}"`, winSymlinkToUncBin].join(win32.delimiter));
    mocks.realpath.mockImplementation(async (target: string) => {
      if (target === winCommand) return winTarget;
      if (target === winBin) return winBin;
      if (target === winSymlinkToUncBin) return "\\\\remote-host\\share\\bin";
      if (target === localKeyringSymlink) return uncKeyringPath;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await refreshVercelCliConnection();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [, , options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(options.env?.PATH).toBe(winBin);

    for (const resolvedKeyring of [uncKeyringPath, localKeyringSymlink]) {
      const loadSpy = vi.fn();
      mocks.realpath.mockClear();
      mocks.entry.mockClear();
      mocks.createRequire.mockImplementation(() => {
        const fn = (specifier: string) => {
          loadSpy(specifier);
          return {
            Entry: class {
              constructor(service: string, name: string) {
                mocks.entry(service, name);
              }
              getPassword() {
                return mocks.password();
              }
            },
          };
        };
        fn.resolve = (specifier: string) => {
          if (specifier === "vercel/package.json") {
            return "C:\\Program Files\\vercel\\node_modules\\vercel\\package.json";
          }
          if (specifier === "@napi-rs/keyring") return resolvedKeyring;
          throw Object.assign(new Error(`MODULE_NOT_FOUND: ${specifier}`), {
            code: "MODULE_NOT_FOUND",
          });
        };
        return fn;
      });

      expect(await readVercelCliConnection()).toBeUndefined();
      expect(loadSpy).not.toHaveBeenCalled();
      expect(mocks.entry).not.toHaveBeenCalled();
      if (resolvedKeyring === uncKeyringPath) {
        expect(mocks.realpath).not.toHaveBeenCalledWith(uncKeyringPath);
      }
    }
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  }
});
