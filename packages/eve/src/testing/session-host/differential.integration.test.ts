// @linux-only: multi-host differential trajectory oracle (fenced vs local)
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import {
  generateTrajectory,
  runOnFencedHost,
  runOnLocalHost,
  shrinkDivergence,
  type TrajectoryCommand,
} from "./differential-trajectory.js";

async function assertParity(commands: readonly TrajectoryCommand[], label: string): Promise<void> {
  const [fenced, local] = await Promise.all([runOnFencedHost(commands), runOnLocalHost(commands)]);
  if (!isDeepStrictEqual(fenced, local)) {
    const minimal = await shrinkDivergence(commands, async (candidate) => {
      const [a, b] = await Promise.all([runOnFencedHost(candidate), runOnLocalHost(candidate)]);
      return !isDeepStrictEqual(a, b);
    });
    expect(
      local,
      `Host divergence on ${label} (shrunk ${commands.length} -> ${minimal.length}): ${JSON.stringify(minimal)}`,
    ).toEqual(fenced);
  }
  expect(fenced.streamViolations).toEqual([]);
  expect(local.streamViolations).toEqual([]);
}

describe("differential trajectory oracle: hosts/fenced === hosts/local", () => {
  it("matches across 15 seeded randomized multi-turn, tool, approval, and clear trajectories", async () => {
    for (let i = 0; i < 15; i += 1) {
      const seed = 20_261_900 + i * 101;
      await assertParity(generateTrajectory(seed), `seed=${seed}`);
    }
  }, 60_000);

  it("matches on approve, deny, interrupt-while-held, and clear edge trajectories", async () => {
    const cases: ReadonlyArray<readonly [string, readonly TrajectoryCommand[]]> = [
      [
        "approve-then-clear-then-tool",
        [
          { kind: "send", mode: "approval" },
          { decision: "approve", kind: "answer" },
          { kind: "clear" },
          { kind: "send", mode: "tool" },
        ],
      ],
      [
        "deny-approval-runs-zero-times",
        [
          { kind: "send", mode: "approval" },
          { decision: "deny", kind: "answer" },
          { kind: "send", mode: "text" },
        ],
      ],
      [
        "follow-up-message-withdraws-open-approval",
        [
          { kind: "send", mode: "approval" },
          { kind: "send", mode: "text" },
          { kind: "send", mode: "tool" },
        ],
      ],
    ];
    for (const [label, commands] of cases) {
      await assertParity(commands, label);
    }
  });
});
