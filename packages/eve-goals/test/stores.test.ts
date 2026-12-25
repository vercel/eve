import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLocalGoalsHost } from "../extension/lib/default-host.ts";
import type { GoalStore } from "../extension/lib/host.ts";
import { createFileGoalStore } from "../extension/lib/stores/file.ts";
import { createMemoryGoalStore } from "../extension/lib/stores/memory.ts";

function runGoalStoreSuite(
  name: string,
  makeStore: () => Promise<{ store: GoalStore; cleanup: () => Promise<void> }>,
) {
  describe(name, () => {
    it("creates, reads, lists, updates budget, and halts goals", async () => {
      const { store, cleanup } = await makeStore();
      try {
        const created = await store.create({
          slug: "goal-alpha",
          goal: "Make tests fast",
          ownerUserId: "user-1",
          budgetUsdMicros: 5_000_000,
          maxExperiments: 10,
        });
        assert.equal(created.slug, "goal-alpha");
        assert.equal(created.state, "running");
        assert.equal(created.budgetUsdMicros, 5_000_000);
        assert.equal(await store.isHalted("goal-alpha"), false);

        const dup = await store.create({
          slug: "goal-alpha",
          goal: "Different text",
          ownerUserId: "user-1",
          budgetUsdMicros: 1_000_000,
        });
        assert.equal(dup.goal, "Make tests fast");

        const list = await store.list("user-1");
        assert.equal(list.length, 1);
        assert.equal((await store.list("user-2")).length, 0);

        const updated = await store.updateBudget("goal-alpha", 8_000_000);
        assert.equal(updated?.budgetUsdMicros, 8_000_000);

        const halted = await store.halt("goal-alpha", "completed", "Done");
        assert.equal(halted?.state, "completed");
        assert.equal(await store.isHalted("goal-alpha"), true);
      } finally {
        await cleanup();
      }
    });

    it("records idempotent usage, sessions, events, and attempt claims", async () => {
      const { store, cleanup } = await makeStore();
      try {
        await store.create({
          slug: "goal-beta",
          goal: "Reduce latency",
          ownerUserId: "user-1",
          budgetUsdMicros: 10_000_000,
        });

        await store.registerSession("sess-1", "goal-beta");
        assert.deepEqual(await store.findSession("sess-1"), { goalSlug: "goal-beta" });
        await store.settleSession("sess-1", "completed");
        await store.reopenSession("sess-1");

        const first = await store.recordUsage({
          idempotencyKey: "k1",
          goalSlug: "goal-beta",
          sessionId: "sess-1",
          costUsdMicros: 250_000,
        });
        assert.equal(first.applied, true);
        assert.equal(first.spentUsdMicros, 250_000);

        const replay = await store.recordUsage({
          idempotencyKey: "k1",
          goalSlug: "goal-beta",
          sessionId: "sess-1",
          costUsdMicros: 250_000,
        });
        assert.equal(replay.applied, false);
        assert.equal(replay.spentUsdMicros, 250_000);

        const seq1 = await store.nextSeq("goal-beta");
        assert.equal(seq1, 1);
        await store.setProgressRoot("goal-beta", "root-1");
        assert.equal((await store.get("goal-beta"))?.progressRoot, "root-1");

        const stored = await store.appendEvent("goal-beta", {
          schema: "goal.heartbeat",
          version: 1,
          data: {
            goalSlug: "goal-beta",
            seq: 2,
            ts: "2026-01-01T00:00:00.000Z",
            state: "running",
            summary: "still working",
          },
        } as never);
        assert.equal(stored.seq, 2);
        const events = await store.listEvents("goal-beta");
        assert.equal(events.length, 1);

        const c1 = await store.claimAttempt("goal-beta", "exp-1", "verifier-a");
        assert.equal(c1.ok, true);
        const c2 = await store.claimAttempt("goal-beta", "exp-1", "verifier-b");
        assert.equal(c2.ok, false);
        assert.equal(c2.holder, "verifier-a");
        assert.equal(await store.finalizeAttempt("goal-beta", "exp-1", "verifier-b"), false);
        assert.equal(await store.finalizeAttempt("goal-beta", "exp-1", "verifier-a", "keep"), true);
        assert.equal((await store.claimAttempt("goal-beta", "exp-1", "verifier-a")).ok, false);
      } finally {
        await cleanup();
      }
    });
  });
}

runGoalStoreSuite("createMemoryGoalStore", async () => ({
  store: createMemoryGoalStore(() => new Date("2026-01-01T00:00:00.000Z")),
  cleanup: async () => {},
}));

runGoalStoreSuite("createFileGoalStore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-goals-store-"));
  return {
    store: createFileGoalStore(dir, () => new Date("2026-01-01T00:00:00.000Z")),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

describe("createLocalGoalsHost", () => {
  it("runs goal operations out of the box without Board", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-host-"));
    try {
      const host = createLocalGoalsHost({ dir });
      const created = await host.runOperation(
        "goal.create",
        { goal: "Ship standalone goals", budgetUsd: 2.5, startKey: "goal-local-1" },
        {} as never,
      );
      assert.equal(created.slug, "goal-local-1");
      assert.equal(created.state, "running");

      const updated = await host.runOperation(
        "goal.budget.update",
        { slug: "goal-local-1", budgetUsd: 4 },
        {} as never,
      );
      assert.equal(updated.budgetUsd, 4);

      const completed = await host.runOperation(
        "goal.complete",
        { slug: "goal-local-1" },
        {} as never,
      );
      assert.equal(completed.state, "completed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
