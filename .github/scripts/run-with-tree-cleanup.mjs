import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGBREAK: 130,
  SIGTERM: 143,
};

export function killProcessTree(
  pid,
  { platform = process.platform, spawnSyncImpl = spawnSync, killImpl = process.kill } = {},
) {
  if (!pid || pid <= 0) return;

  if (platform === "win32") {
    spawnSyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }

  try {
    killImpl(-pid, "SIGTERM");
  } catch {
    try {
      killImpl(pid, "SIGTERM");
    } catch {
      // Process already exited.
    }
  }
}

export function runWithTreeCleanup(
  argv,
  {
    platform = process.platform,
    spawnImpl = spawn,
    spawnSyncImpl = spawnSync,
    killImpl = process.kill,
    processObj = process,
  } = {},
) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length === 0) {
    throw new Error("Usage: node .github/scripts/run-with-tree-cleanup.mjs <command> [...args]");
  }

  const [command, ...commandArgs] = args;
  const useShell = platform === "win32" && /\.(?:cmd|bat)$/iu.test(command);

  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, commandArgs, {
      stdio: "inherit",
      detached: platform !== "win32",
      shell: useShell,
    });

    let terminatedBySignal = null;
    const signals =
      platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGTERM"] : ["SIGINT", "SIGTERM"];
    const handlers = new Map();

    const cleanupListeners = () => {
      for (const [signal, handler] of handlers) {
        processObj.off(signal, handler);
      }
      handlers.clear();
    };

    for (const signal of signals) {
      const handler = () => {
        if (terminatedBySignal !== null) return;
        terminatedBySignal = signal;
        killProcessTree(child.pid, { platform, spawnSyncImpl, killImpl });
        cleanupListeners();
        resolve(SIGNAL_EXIT_CODES[signal] ?? 1);
      };
      handlers.set(signal, handler);
      processObj.on(signal, handler);
    }

    child.on("error", (error) => {
      cleanupListeners();
      reject(error);
    });

    child.on("exit", (code, signal) => {
      if (terminatedBySignal !== null) return;
      cleanupListeners();
      if (signal) {
        resolve(SIGNAL_EXIT_CODES[signal] ?? 1);
        return;
      }
      resolve(code ?? 1);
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
