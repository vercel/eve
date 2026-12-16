import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGBREAK: 130,
  SIGTERM: 143,
};

const TASKKILL_TIMEOUT_MS = 5_000;

function quoteCmdToken(token) {
  if (/[\r\n\0"%]/u.test(token)) {
    throw new Error(
      "Command arguments for Windows batch execution must not contain control characters, quotes, or %.",
    );
  }
  const escaped = token.replace(/(\\*)$/u, "$1$1");
  return `"${escaped}"`;
}

function buildSpawnSpec(command, commandArgs, platform, env) {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)) {
    const cmdLine = [command, ...commandArgs].map(quoteCmdToken).join(" ");
    return {
      file: env.ComSpec || "cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", `"${cmdLine}"`],
      options: {
        stdio: "inherit",
        detached: true,
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    };
  }

  return {
    file: command,
    args: commandArgs,
    options: {
      stdio: "inherit",
      detached: true,
      ...(platform === "win32" ? { windowsHide: true } : {}),
    },
  };
}

export function runWithTreeCleanup(
  argv,
  {
    platform = process.platform,
    spawnImpl = spawn,
    spawnSyncImpl = spawnSync,
    processObj = process,
    env = process.env,
  } = {},
) {
  if (argv.length === 0) {
    throw new Error("Usage: node .github/scripts/run-with-tree-cleanup.mjs <command> [...args]");
  }

  const [command, ...commandArgs] = argv;
  const spec = buildSpawnSpec(command, commandArgs, platform, env);

  return new Promise((resolve, reject) => {
    const child = spawnImpl(spec.file, spec.args, spec.options);
    let terminatedBySignal = null;
    const signals =
      platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGTERM"] : ["SIGINT", "SIGTERM"];
    const listeners = [];

    const cleanupListeners = () => {
      for (const [signal, handler] of listeners) {
        processObj.off(signal, handler);
      }
      listeners.length = 0;
    };

    for (const signal of signals) {
      const handler = () => {
        if (terminatedBySignal !== null) return;
        terminatedBySignal = signal;
        if (child.pid && child.pid > 0) {
          if (platform === "win32") {
            spawnSyncImpl("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              timeout: TASKKILL_TIMEOUT_MS,
            });
          } else {
            try {
              process.kill(-child.pid, "SIGTERM");
            } catch {
              // Process group already exited.
            }
          }
        }
        cleanupListeners();
        resolve(SIGNAL_EXIT_CODES[signal] ?? 1);
      };
      listeners.push([signal, handler]);
      processObj.on(signal, handler);
    }

    child.on("error", (error) => {
      cleanupListeners();
      reject(error);
    });

    child.on("exit", (code, signal) => {
      if (terminatedBySignal !== null) return;
      cleanupListeners();
      resolve(signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : (code ?? 1));
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const exitCode = await runWithTreeCleanup(process.argv.slice(2));
    process.exit(exitCode);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
