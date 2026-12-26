import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLocalGoalsHost } from "../extension/lib/default-host.ts";
import { resolveGoalBundle } from "../extension/lib/goal-bundles.ts";
import type { GoalStore } from "../extension/lib/host.ts";
import { GoalInputError } from "../extension/lib/input-error.ts";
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

    it("serializes concurrent recordUsage calls without losing spend", async () => {
      const { store, cleanup } = await makeStore();
      try {
        await store.create({
          slug: "goal-concurrent",
          goal: "Concurrent spend",
          ownerUserId: "user-1",
          budgetUsdMicros: 10_000_000,
        });
        await Promise.all(
          Array.from({ length: 10 }, (_, idx) =>
            store.recordUsage({
              idempotencyKey: `k-${idx}`,
              goalSlug: "goal-concurrent",
              sessionId: "sess-c",
              costUsdMicros: 100,
            }),
          ),
        );
        const record = await store.get("goal-concurrent");
        assert.equal(record?.spentUsdMicros, 1000);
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

  it("backs runtime, resolves orchestrator bundle, enforces 404/409, propagates timeoutSec, and reads usage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-host-reg-"));
    try {
      const host = createLocalGoalsHost({ dir });
      const ctx = { session: { id: "sess-local-1" } } as never;

      await host.runOperation(
        "goal.create",
        {
          goal: "Local runtime test",
          budgetUsd: 3,
          startKey: "goal-reg-1",
          timeoutSec: 60,
          maxInflight: 2,
          clientOptions: { maxInflight: 2 },
        },
        ctx,
      );

      const turn = await host.turnOf(ctx);
      assert.equal(turn.goalSlug, "goal-reg-1");
      assert.equal(resolveGoalBundle(turn.row, turn.goalSlug), "goal-orchestrator");

      const rt = host.runtime();
      assert.ok(rt);
      const record = await rt.getGoal("goal-reg-1");
      assert.equal(record?.request.timeoutSec, 60);
      assert.ok(record?.deadlineAt);
      assert.deepEqual(record?.clientOptions, { maxInflight: 2 });

      const appended = await rt.appendProgress(turn, "goal-reg-1", {
        schema: "goal.heartbeat",
        data: { state: "running", summary: "ok" },
      });
      assert.ok(appended.seq >= 1);
      assert.equal((await rt.listProgress("goal-reg-1")).length, 1);

      const parsed = host.enforcement.readUsage(
        { idempotencyKey: "u-1", costUsd: 0.25, inputTokens: 100, outputTokens: 50 },
        { session: { id: "sess-local-1" } },
      );
      assert.deepEqual(parsed, {
        sessionId: "sess-local-1",
        idempotencyKey: "u-1",
        counts: { costUsdMicros: 250_000, inputTokens: 100, outputTokens: 50 },
      });

      await assert.rejects(
        () => host.runOperation("goal.stop", { slug: "does-not-exist" }, ctx),
        (err: unknown) => err instanceof GoalInputError && err.status === 404,
      );

      await host.runOperation("goal.complete", { slug: "goal-reg-1" }, ctx);
      await assert.rejects(
        () => host.runOperation("goal.stop", { slug: "goal-reg-1" }, ctx),
        (err: unknown) => err instanceof GoalInputError && err.status === 409,
      );
      await assert.rejects(
        () => host.runOperation("goal.budget.update", { slug: "goal-reg-1", budgetUsd: 5 }, ctx),
        (err: unknown) => err instanceof GoalInputError && err.status === 409,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
