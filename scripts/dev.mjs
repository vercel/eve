// Runs eve's watch build and the weather fixture together (`pnpm dev`). Each
// command runs in its own process group, because it fans out into a tree
// (pnpm → shell → tsc/eve) that a signal to the direct child alone would orphan.
import { spawn } from "node:child_process";

const commands = [
  { label: "eve", args: ["--filter", "eve", "run", "dev"] },
  // Port 0 asks the OS to allocate an available port atomically.
  {
    label: "weather-agent",
    args: ["--filter", "weather-agent", "run", "dev", "--no-ui", "--port", "0"],
  },
];

const children = [];
let isShuttingDown = false;
let pendingChildren = commands.length;
let processExitCode = 0;

function killProcessGroup(child, signal) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

function stopAll(signal = "SIGTERM") {
  if (isShuttingDown) return;
  isShuttingDown = true;
  for (const child of children) killProcessGroup(child, signal);
  // Escalate for a wedged watcher; unref so the timer never keeps this process alive.
  setTimeout(() => {
    for (const child of children) killProcessGroup(child, "SIGKILL");
  }, 5000).unref();
}

for (const command of commands) {
  const child = spawn("pnpm", command.args, { env: process.env, stdio: "inherit", detached: true });
  child.on("exit", (code) => {
    pendingChildren -= 1;
    if (!isShuttingDown && code !== 0) {
      processExitCode = code ?? 1;
      stopAll();
    }
    if (pendingChildren === 0) process.exit(processExitCode);
  });
  child.on("error", (error) => {
    console.error(`[dev:${command.label}] ${error.message}`);
    processExitCode = 1;
    stopAll();
  });
  children.push(child);
}

process.on("SIGINT", () => stopAll("SIGINT"));
process.on("SIGTERM", () => stopAll("SIGTERM"));
process.on("exit", () => {
  for (const child of children) killProcessGroup(child, "SIGKILL");
});
