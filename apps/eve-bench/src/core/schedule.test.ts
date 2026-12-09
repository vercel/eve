import assert from "node:assert/strict";
import test from "node:test";

import { scheduleTrials } from "./schedule.ts";

test("scheduleTrials orders in attempt-major waves with deterministic per-wave task shuffling", () => {
  const tasks = ["t1", "t2", "t3", "t4", "t5", "t6"];
  const plan = scheduleTrials(tasks, 3, "run-42");
  assert.equal(plan.length, 18);

  // Every wave runs each task once before any task starts its next attempt.
  for (let wave = 0; wave < 3; wave++) {
    const slice = plan.slice(wave * 6, (wave + 1) * 6);
    assert.ok(slice.every((entry) => entry.attempt === wave + 1));
    assert.deepEqual(slice.map((entry) => entry.task).sort(), tasks);
  }

  // Deterministic across harnesses sharing the same run seed.
  assert.deepEqual(scheduleTrials(tasks, 3, "run-42"), plan);

  // Distinct waves use distinct permutations (not identical fixed order every wave).
  const wave1 = plan.slice(0, 6).map((entry) => entry.task);
  const wave2 = plan.slice(6, 12).map((entry) => entry.task);
  assert.notDeepEqual(wave1, wave2);
});
