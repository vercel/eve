// @linux-only: multi-host differential trajectory oracle (fenced memory/sqlite vs local immediate/workflowStepHost)
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import {
  generateTrajectory,
  runOnFencedHost,
  runOnLocalHost,
  shrinkDivergence,
  type TrajectoryCommand,
} from "./differential-trajectory.js";

async function runFourHosts(commands: readonly TrajectoryCommand[]) {
  return await Promise.all([
    runOnFencedHost(commands, { storage: "memory" }),
    runOnFencedHost(commands, { storage: "sqlite" }),
    runOnLocalHost(commands, { stepHost: "immediate" }),
    runOnLocalHost(commands, { stepHost: "workflow" }),
  ]);
}

async function assertParity(commands: readonly TrajectoryCommand[], label: string): Promise<void> {
  const [fencedMem, fencedSqlite, localImm, localWf] = await runFourHosts(commands);
  const allMatch =
    isDeepStrictEqual(fencedMem, fencedSqlite) &&
    isDeepStrictEqual(fencedMem, localImm) &&
    isDeepStrictEqual(fencedMem, localWf);
  if (!allMatch) {
    const minimal = await shrinkDivergence(commands, async (candidate) => {
      const [a, b, c, d] = await runFourHosts(candidate);
      return !(isDeepStrictEqual(a, b) && isDeepStrictEqual(a, c) && isDeepStrictEqual(a, d));
    });
    const detail = `${label} (shrunk ${commands.length} -> ${minimal.length}): ${JSON.stringify(minimal)}`;
    expect(fencedSqlite, `fenced(sqlite) vs fenced(memory) on ${detail}`).toEqual(fencedMem);
    expect(localImm, `local(immediate) vs fenced(memory) on ${detail}`).toEqual(fencedMem);
    expect(localWf, `local(workflowStepHost) vs fenced(memory) on ${detail}`).toEqual(fencedMem);
  }
  expect(fencedMem.streamViolations).toEqual([]);
  expect(fencedSqlite.streamViolations).toEqual([]);
  expect(localImm.streamViolations).toEqual([]);
  expect(localWf.streamViolations).toEqual([]);
}

describe("differential trajectory oracle: fenced(memory) === fenced(sqlite) === local(immediate) === local(workflowStepHost)", () => {
  it("matches across 15 seeded randomized trajectories covering tools, approvals, cancel, follow-up while held, compact, budget, clear, and end", async () => {
    for (let i = 0; i < 15; i += 1) {
      const seed = 20_261_900 + i * 101;
      await assertParity(generateTrajectory(seed), `seed=${seed}`);
    }
  }, 60_000);

  it("matches on cancel-while-held, follow-up-while-held, compact, budget continue/stop, and terminal session.end edge trajectories", async () => {
    const cases: ReadonlyArray<readonly [string, readonly TrajectoryCommand[]]> = [
      [
        "cancel-while-held-approval",
        [
          { kind: "send", mode: "approval" },
          { kind: "cancel" },
          { kind: "send", mode: "tool" },
          { kind: "end" },
        ],
      ],
      [
        "follow-up-while-held-approval",
        [
          { kind: "send", mode: "approval" },
          { kind: "withdraw-approval" },
          { kind: "send", mode: "tool" },
        ],
      ],
      [
        "compact-after-turns-then-continue",
        [
          { kind: "send", mode: "text" },
          { kind: "send", mode: "tool" },
          { kind: "compact" },
          { kind: "send", mode: "text" },
          { kind: "end" },
        ],
      ],
      [
        "budget-continue-resets-window",
        [
          { kind: "send", mode: "budget" },
          { kind: "send", mode: "text" },
          { decision: "approve", kind: "answer" },
          { kind: "send", mode: "tool" },
          { kind: "end" },
        ],
      ],
      [
        "budget-stop-cancels-held-turn",
        [
          { kind: "send", mode: "budget" },
          { kind: "send", mode: "text" },
          { decision: "deny", kind: "answer" },
          { kind: "end" },
        ],
      ],
      [
        "approve-then-clear-then-deny-then-end",
        [
          { kind: "send", mode: "approval" },
          { decision: "approve", kind: "answer" },
          { kind: "clear" },
          { kind: "send", mode: "approval" },
          { decision: "deny", kind: "answer" },
          { kind: "end" },
        ],
      ],
    ];
    for (const [label, commands] of cases) {
      await assertParity(commands, label);
    }
  }, 60_000);
});
