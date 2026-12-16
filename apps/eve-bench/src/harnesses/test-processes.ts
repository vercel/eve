import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Test helper: whether `pid` is still running. A zombie still accepts signal 0 but has exited. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  let state: string | undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    state = stat.slice(stat.lastIndexOf(")") + 2)[0];
  } catch {
    try {
      state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim()[0];
    } catch {
      return false;
    }
  }
  return state !== undefined && state !== "Z";
}

/** Test helper: waits up to `timeoutMs` for a killed, possibly orphaned, process to stop running. */
export async function exited(pid: number, timeoutMs = 5_000): Promise<boolean> {
  for (const started = Date.now(); Date.now() - started < timeoutMs;) {
    if (!running(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !running(pid);
}
