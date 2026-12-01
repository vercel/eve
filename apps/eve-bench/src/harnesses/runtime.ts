import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import type { HarnessRunContext } from "../core/harness.ts";

/**
 * Milliseconds a CLI harness may run its CLI, leaving time to write result.json before the trial's
 * agent timeout. It is relative, not an epoch: the host sets it, but the supervisor inside the
 * container turns it into a deadline on its own clock, so clock skew between the host and a
 * VM-backed container cannot move the deadline.
 */
export const AGENT_BUDGET_ENV = "EVE_BENCH_AGENT_BUDGET_MS";

/** The CLI's budget for an agent step: the timeout minus a tenth of it (1 s to 30 s) kept for writing the result, or undefined without a timeout. */
export function agentBudgetMs(agentTimeoutMs: number | undefined): number | undefined {
  if (agentTimeoutMs === undefined || !Number.isFinite(agentTimeoutMs) || agentTimeoutMs <= 0)
    return undefined;
  const margin = Math.min(30_000, Math.max(1_000, agentTimeoutMs / 10));
  return Math.max(0, Math.floor(agentTimeoutMs - margin));
}

/** The budget env for the agent step. */
export function agentBudgetEnv(ctx: HarnessRunContext): Record<string, string> {
  const budget = agentBudgetMs(ctx.agentTimeoutMs);
  return budget === undefined ? {} : { [AGENT_BUDGET_ENV]: String(budget) };
}

/**
 * The deadline for the budget in `value`, on the monotonic clock of the process that reads it, or
 * undefined without a budget. Supervisors and runners call it once, as they start.
 */
export function agentDeadline(
  value: string | undefined,
  now = performance.now(),
): number | undefined {
  const budget = Number(value);
  return value && Number.isFinite(budget) && budget >= 0 ? now + budget : undefined;
}

/** Milliseconds left before `deadline` (0 once it passed), or undefined without a deadline. */
export function msUntilDeadline(
  deadline: number | undefined,
  now = performance.now(),
): number | undefined {
  return deadline === undefined ? undefined : Math.max(0, deadline - now);
}

/** The failure a trial scores as an agent timeout. */
export function agentTimeoutFailure(): { type: string; message: string } {
  return {
    type: "agent.timeout",
    message:
      "the agent was still running at its deadline and was stopped before the agent timeout to record its result",
  };
}

/**
 * SIGKILLs a CLI and its descendants. The CLI stays in its runner's process group so the trial's
 * hard kill of that group reaches it; this deadline kill walks parent links instead. It stops the
 * CLI first and each descendant as it is found, so no process in the tree can fork past the walk,
 * then kills the finished tree. A process that already left the tree (a daemon reparented to init)
 * is not reached.
 */
export function killProcessTree(pid: number): void {
  const send = (target: number, signal: NodeJS.Signals) => {
    try {
      process.kill(target, signal);
    } catch {
      /* Already exited. */
    }
  };
  send(pid, "SIGSTOP");
  const tree = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [child, parent] of processParents()) {
      if (tree.has(parent) && !tree.has(child)) {
        tree.add(child);
        send(child, "SIGSTOP");
        grew = true;
      }
    }
  }
  for (const target of tree) send(target, "SIGKILL");
}

/** [pid, parent pid] of every process, from Linux /proc or, without it (macOS), from ps. */
export function processParents(): [number, number][] {
  const parents: [number, number][] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    /* No /proc. */
  }
  for (const entry of entries) {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // The command name may contain spaces and parentheses; the state and parent pid follow its last ")".
      parents.push([Number(entry), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])]);
    } catch {
      /* Exited while listing. */
    }
  }
  if (entries.length > 0) return parents;
  try {
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split(
      "\n",
    )) {
      const [pid, parent] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(parent))
        parents.push([pid as number, parent as number]);
    }
  } catch {
    /* Neither /proc nor ps: only the CLI itself is killed. */
  }
  return parents;
}

/** Marks a result as stopped at the deadline when the supervisor left its timeout file, keeping the usage parsed so far. */
export async function withAgentTimeout(
  result: object,
  timeoutPath: string | undefined,
): Promise<object> {
  if (!timeoutPath) return result;
  let failure;
  try {
    failure = JSON.parse(await readFile(timeoutPath, "utf8"));
  } catch {
    return result;
  }
  return { ...result, status: "failed", failure };
}

/**
 * The exit status a runner reports for its CLI. A CLI stopped at its deadline reports 124, as
 * `timeout(1)` does, even when it exited 0 just as it was being stopped, so the trial still sees a
 * failed agent step with an agent.timeout failure.
 */
export function supervisedExitCode(
  timedOut: boolean,
  code: number | null,
  signalNumber = 0,
): number {
  return timedOut ? 124 : (code ?? 128 + signalNumber);
}

/** `value` when it is a plain JSON object. */
export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `value` when it is a finite, non-negative number: a token count or cost. */
export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * `node supervise.mjs <timeout-file> <command> [args...]` runs a shell-based harness's CLI. When the
 * EVE_BENCH_AGENT_BUDGET_MS budget, counted from its own start, runs out, it writes the
 * agent.timeout failure to <timeout-file>, kills the CLI's process tree, and exits 124; otherwise
 * its exit status is the CLI's, as the shell would report it. The CLI keeps the supervisor's
 * process group, so the trial's hard kill of the agent step's group reaches it.
 */
export const SUPERVISE_MJS = `import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";

${[agentTimeoutFailure, agentDeadline, msUntilDeadline, supervisedExitCode, killProcessTree, processParents].join("\n")}

const [timeoutPath, command, ...args] = process.argv.slice(2);
if (!timeoutPath || !command) throw new Error("usage: supervise.mjs <timeout-file> <command> [args...]");
const remainingMs = msUntilDeadline(agentDeadline(process.env[${JSON.stringify(AGENT_BUDGET_ENV)}]));
rmSync(timeoutPath, { force: true });
// No process group of its own: the trial's hard kill of the agent step's group must reach the CLI.
const child = spawn(command, args, { stdio: "inherit" });
let timedOut = false;
const timer = remainingMs === undefined
  ? undefined
  : setTimeout(() => {
      timedOut = true;
      writeFileSync(timeoutPath, JSON.stringify(agentTimeoutFailure()));
      if (child.pid !== undefined) killProcessTree(child.pid);
    }, remainingMs);
child.on("error", (error) => {
  clearTimeout(timer);
  console.error(error.message);
  process.exitCode = 127;
});
child.on("close", (code, signal) => {
  clearTimeout(timer);
  process.exitCode ??= supervisedExitCode(timedOut, code, constants.signals[signal]);
});
`;
