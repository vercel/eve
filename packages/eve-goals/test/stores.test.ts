import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createLocalGoalsHost } from "../extension/lib/default-host.ts";
import { createGoalHook, crossedSpendThresholds } from "../extension/lib/goal-hook.ts";
import {
  CreateGoalInputSchema,
  StopGoalOperationInputSchema,
} from "../extension/lib/goal-operation-schemas.ts";
import type { GoalEnforcement, GoalStore } from "../extension/lib/host.ts";
import { DatabaseSync } from "node:sqlite";
import { createFileGoalStore } from "../extension/lib/stores/file.ts";
import { createLibsqlGoalStore, type LibsqlClient } from "../extension/lib/stores/libsql.ts";
import { createMemoryGoalStore } from "../extension/lib/stores/memory.ts";

function runGoalStoreSuite(
  name: string,
  makeStore: () => Promise<{ store: GoalStore; cleanup: () => Promise<void> }>,
) {
  describe(name, () => {
    it("creates, reads, lists, updates budget, and halts goals with startKey idempotency", async () => {
      const { store, cleanup } = await makeStore();
      try {
        const created = await store.create({
          slug: "goal-alpha",
          goal: "Make tests fast",
          ownerUserId: "user-1",
          budgetUsdMicros: 5_000_000,
          deadlineAt: "2026-01-01T01:00:00.000Z",
        });
        assert.equal(created.slug, "goal-alpha");
        assert.equal(created.state, "running");
        assert.equal(created.budgetUsdMicros, 5_000_000);
        assert.equal(created.deadlineAt, "2026-01-01T01:00:00.000Z");
        assert.equal(await store.isHalted("goal-alpha"), false);
        const dup = await store.create({
          slug: "goal-alpha",
          goal: "Different text",
          ownerUserId: "user-1",
          budgetUsdMicros: 1_000_000,
        });
        assert.equal(dup.goal, "Make tests fast");
        assert.equal(dup.budgetUsdMicros, 5_000_000);

        const list = await store.list("user-1");
        assert.equal(list.length, 1);
        assert.equal((await store.list("user-2")).length, 0);

        const updated = await store.updateBudget("goal-alpha", 8_000_000);
        assert.equal(updated?.budgetUsdMicros, 8_000_000);

        const halted = await store.halt("goal-alpha", "completed", "Done");
        assert.equal(halted?.state, "completed");
        assert.equal(halted?.reason, "Done");
        assert.equal(await store.isHalted("goal-alpha"), true);
      } finally {
        await cleanup();
      }
    });

    it("records idempotent usage, sessions, and lifecycle events", async () => {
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

        const stored = await store.appendEvent("goal-beta", {
          type: "goal.started",
          data: { summary: "started" },
        });
        assert.equal(stored.seq, 1);
        const events = await store.listEvents("goal-beta");
        assert.equal(events.length, 1);
        assert.equal(events[0]?.event.type, "goal.started");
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
  it("wires timeoutSec -> deadlineAt, startKey idempotency, goal_stop, and goal_complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-host-"));
    try {
      const fixedNow = () => new Date("2026-01-01T00:00:00.000Z");
      const host = createLocalGoalsHost({ dir, now: fixedNow });

      const created = await host.runOperation(
        "goal.create",
        {
          goal: "Ship standalone goals",
          budgetUsd: 2.5,
          startKey: "goal-local-1",
          timeoutSec: 900,
        },
        {} as never,
      );
      assert.equal(created.slug, "goal-local-1");
      assert.equal(created.state, "running");
      assert.equal(created.deadlineAt, "2026-01-01T00:15:00.000Z");
      const dup = await host.runOperation(
        "goal.create",
        { goal: "Other", budgetUsd: 1, startKey: "goal-local-1", timeoutSec: 60 },
        {} as never,
      );
      assert.equal(dup.slug, "goal-local-1");
      assert.equal(dup.deadlineAt, "2026-01-01T00:15:00.000Z");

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

      await host.runOperation(
        "goal.create",
        { goal: "Stoppable goal", budgetUsd: 1, startKey: "goal-local-2" },
        {} as never,
      );
      const stopped = await host.runOperation("goal.stop", { slug: "goal-local-2" }, {} as never);
      assert.equal(stopped.state, "canceled");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("createGoalHook", () => {
  function makeCtx(sessionId: string, goalSlug: string) {
    const cancelled: string[] = [];
    const ended: string[] = [];
    return {
      cancelled,
      ended,
      ctx: {
        session: {
          id: sessionId,
          auth: { current: { attributes: { goalSlug } } },
        },
        cancel(reason: string) {
          cancelled.push(reason);
        },
        end(reason: string) {
          ended.push(reason);
        },
      },
    };
  }

  it("cancels model.requested with timeout and halts when past deadlineAt", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const store = createMemoryGoalStore(() => new Date(nowMs));
    await store.create({
      slug: "goal-timeout",
      goal: "Test timeout",
      ownerUserId: "u1",
      budgetUsdMicros: 5_000_000,
      deadlineAt: "2026-01-01T00:10:00.000Z",
    });

    const enforcement: GoalEnforcement = {
      ledger: store,
      halt: (slug, terminal, reason) => store.halt(slug, terminal, reason),
      readUsage: () => null,
      now: () => new Date(nowMs),
    };
    const hook = createGoalHook(() => enforcement);

    const onModelRequested = hook.events["model.requested"];
    assert.ok(onModelRequested);

    const before = makeCtx("s1", "goal-timeout");
    await onModelRequested({} as never, before.ctx as never);
    assert.deepEqual(before.cancelled, []);

    nowMs = Date.parse("2026-01-01T00:10:01.000Z");
    const after = makeCtx("s1", "goal-timeout");
    await onModelRequested({} as never, after.ctx as never);
    assert.deepEqual(after.cancelled, ["timeout"]);
    await Promise.resolve();
    await Promise.resolve();
    const row = await store.get("goal-timeout");
    assert.equal(row?.state, "failed");
    assert.equal(row?.reason, "timeout");
  });

  it("cancels usage.recorded with budget_exhausted and halts once spent >= budget", async () => {
    const store = createMemoryGoalStore(() => new Date("2026-01-01T00:00:00.000Z"));
    await store.create({
      slug: "goal-budget",
      goal: "Test budget",
      ownerUserId: "u1",
      budgetUsdMicros: 1_000_000,
    });

    const enforcement: GoalEnforcement = {
      ledger: store,
      halt: (slug, terminal, reason) => store.halt(slug, terminal, reason),
      readUsage(data) {
        const d = data as { sessionId: string; idempotencyKey: string; costUsdMicros: number };
        return {
          sessionId: d.sessionId,
          idempotencyKey: d.idempotencyKey,
          counts: { costUsdMicros: d.costUsdMicros },
        };
      },
    };
    const hook = createGoalHook(() => enforcement);

    const onUsageRecorded = hook.events["usage.recorded"];
    const onModelRequested = hook.events["model.requested"];
    assert.ok(onUsageRecorded);
    assert.ok(onModelRequested);

    const turn = makeCtx("s2", "goal-budget");
    await onUsageRecorded(
      { data: { sessionId: "s2", idempotencyKey: "u1", costUsdMicros: 1_200_000 } } as never,
      turn.ctx as never,
    );
    assert.deepEqual(turn.cancelled, ["budget_exhausted"]);
    await Promise.resolve();
    await Promise.resolve();
    const row = await store.get("goal-budget");
    assert.equal(row?.state, "failed");
    assert.equal(row?.reason, "budget_exhausted");

    const nextTurn = makeCtx("s3", "goal-budget");
    await onModelRequested({} as never, nextTurn.ctx as never);
    assert.deepEqual(nextTurn.cancelled, ["goal_halted"]);
  });

  it("enforces worker session usage and lowered budget caps via default createLocalGoalsHost", async () => {
    const store = createMemoryGoalStore(() => new Date("2026-01-01T00:00:00.000Z"));
    const host = createLocalGoalsHost({ store, now: () => new Date("2026-01-01T00:00:00.000Z") });
    const hook = createGoalHook(() => host.enforcement);
    const onUsageRecorded = hook.events["usage.recorded"];
    const onModelRequested = hook.events["model.requested"];
    assert.ok(onUsageRecorded);
    assert.ok(onModelRequested);

    const turn = {} as never;
    await host.runOperation(
      "goal.create",
      {
        goal: "Default host enforcement",
        budgetUsd: 2,
        startKey: "goal-default-host",
      },
      turn,
    );

    const sessionCtx = (sessionId: string, goalSlug?: string) => {
      const cancelled: string[] = [];
      return {
        cancelled,
        ctx: {
          session: {
            id: sessionId,
            auth: { current: { attributes: goalSlug ? { goalSlug } : {} } },
          },
          cancel(reason: string) {
            cancelled.push(reason);
          },
          end() {},
        },
      };
    };

    const usageTurn = sessionCtx("worker-1", "goal-default-host");
    const fullUsage = {
      costUsd: 0.75,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    await onUsageRecorded(
      {
        type: "usage.recorded",
        scope: { turnId: "t1", runId: "run_1" },
        data: { kind: "model", owner: { runId: "run_1" }, usage: fullUsage },
      } as never,
      { ...usageTurn.ctx, occurrence: { idempotencyKey: "worker-1:goal:1.0:fact-1" } } as never,
    );
    await onUsageRecorded(
      {
        type: "usage.recorded",
        scope: { turnId: "t1", runId: "run_1" },
        data: { kind: "model", owner: { runId: "run_1" }, usage: fullUsage },
      } as never,
      { ...usageTurn.ctx, occurrence: { idempotencyKey: "worker-1:goal:1.1:fact-2" } } as never,
    );
    await onUsageRecorded(
      {
        type: "usage.recorded",
        scope: { turnId: "t1", runId: "run_1" },
        data: { kind: "model", owner: { runId: "run_1" }, usage: fullUsage },
      } as never,
      { ...usageTurn.ctx, occurrence: { idempotencyKey: "worker-1:goal:1.1:fact-2" } } as never,
    );
    assert.deepEqual(usageTurn.cancelled, []);
    assert.equal((await store.get("goal-default-host"))?.spentUsdMicros, 1_500_000);

    await host.runOperation(
      "goal.budget.update",
      { slug: "goal-default-host", budgetUsd: 1 },
      turn,
    );

    const nextWorkerTurn = sessionCtx("worker-1", "goal-default-host");
    await onModelRequested({} as never, nextWorkerTurn.ctx as never);
    assert.deepEqual(nextWorkerTurn.cancelled, ["budget_exhausted"]);

    const controllerTurn = sessionCtx("controller-1");
    await onModelRequested({} as never, controllerTurn.ctx as never);
    assert.deepEqual(controllerTurn.cancelled, []);

    await host.runOperation(
      "goal.create",
      { goal: "Unmetered provider", budgetUsd: 5, startKey: "goal-unmetered" },
      turn,
    );
    const unmeteredTurn = sessionCtx("worker-unmetered", "goal-unmetered");
    await onUsageRecorded(
      {
        type: "usage.recorded",
        scope: { turnId: "t2", runId: "run_priced" },
        data: { kind: "model", owner: { runId: "run_priced" }, usage: fullUsage },
      } as never,
      unmeteredTurn.ctx as never,
    );
    assert.equal((await store.get("goal-unmetered"))?.spentUsdMicros, 750_000);
    await onUsageRecorded(
      {
        type: "usage.recorded",
        scope: { turnId: "t2", runId: "run_unmetered" },
        data: {
          kind: "model",
          owner: { runId: "run_unmetered" },
          usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      } as never,
      unmeteredTurn.ctx as never,
    );
    assert.deepEqual(unmeteredTurn.cancelled, ["unmetered_usage"]);
    await Promise.resolve();
    await Promise.resolve();
    const unmeteredRow = await store.get("goal-unmetered");
    assert.equal(unmeteredRow?.state, "failed");
    assert.equal(unmeteredRow?.reason, "unmetered_usage");
    assert.equal(unmeteredRow?.spentUsdMicros, 750_000);
  });

  it("rejects tiny budgets rounding to zero, unknown slugs, and conflicting terminal transitions", async () => {
    const store = createMemoryGoalStore(() => new Date("2026-01-01T00:00:00.000Z"));
    const host = createLocalGoalsHost({ store, now: () => new Date("2026-01-01T00:00:00.000Z") });
    const turn = {} as never;

    await assert.rejects(
      () =>
        host.runOperation("goal.create", { goal: "Tiny", budgetUsd: 1e-9, startKey: "tiny" }, turn),
      /rounds to zero/u,
    );
    await assert.rejects(
      () => host.runOperation("goal.stop", { slug: "missing-goal" }, turn),
      /was not found/u,
    );
    await assert.rejects(
      () => host.runOperation("goal.complete", { slug: "missing-goal" }, turn),
      /was not found/u,
    );
    await assert.rejects(
      () => host.runOperation("goal.budget.update", { slug: "missing-goal", budgetUsd: 5 }, turn),
      /was not found/u,
    );

    await host.runOperation(
      "goal.create",
      { goal: "Transitions", budgetUsd: 5, startKey: "g-trans" },
      turn,
    );
    await host.runOperation("goal.stop", { slug: "g-trans" }, turn);
    const idempotentStop = await host.runOperation("goal.stop", { slug: "g-trans" }, turn);
    assert.equal(idempotentStop.state, "canceled");

    await assert.rejects(
      () => host.runOperation("goal.complete", { slug: "g-trans" }, turn),
      /cannot transition/u,
    );
    await assert.rejects(
      () => host.runOperation("goal.budget.update", { slug: "g-trans", budgetUsd: 10 }, turn),
      /budget cannot be updated/u,
    );
  });

  it("keeps file store slugs collision-free and preserves state under overlapping writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-sqlite-"));
    try {
      const store = createFileGoalStore(dir, () => new Date("2026-01-01T00:00:00.000Z"));
      await store.create({
        slug: "a/b",
        goal: "Slash",
        ownerUserId: "u1",
        budgetUsdMicros: 5_000_000,
      });
      await store.create({
        slug: "a_b",
        goal: "Underscore",
        ownerUserId: "u1",
        budgetUsdMicros: 5_000_000,
      });
      await store.create({
        slug: "_sessions",
        goal: "Reserved-looking",
        ownerUserId: "u1",
        budgetUsdMicros: 5_000_000,
      });

      assert.equal((await store.get("a/b"))?.goal, "Slash");
      assert.equal((await store.get("a_b"))?.goal, "Underscore");
      assert.equal((await store.get("_sessions"))?.goal, "Reserved-looking");

      await Promise.all([
        store.recordUsage({
          idempotencyKey: "c1",
          goalSlug: "a/b",
          sessionId: "s1",
          costUsdMicros: 300_000,
        }),
        store.recordUsage({
          idempotencyKey: "c2",
          goalSlug: "a/b",
          sessionId: "s1",
          costUsdMicros: 400_000,
        }),
        store.halt("a/b", "canceled", "stop"),
      ]);

      const row = await store.get("a/b");
      assert.equal(row?.state, "canceled");
      assert.equal(row?.spentUsdMicros, 700_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses Board transport for coordination and libSQL for atomic spend/stop accounting", async () => {
    const boardEvents: Array<{
      kind: "post" | "reply";
      target: string;
      text: string;
      state?: string;
    }> = [];
    const boardDir = await mkdtemp(join(tmpdir(), "eve-goals-board-host-"));
    try {
      const seenPostIds = new Set<string>();
      const makeBoard = () => ({
        async post(
          channel: string,
          { id, text, labels }: { id?: string; text: string; labels?: Record<string, string> },
        ) {
          const msgId = id ?? `msg-${boardEvents.length + 1}`;
          if (!seenPostIds.has(msgId)) {
            seenPostIds.add(msgId);
            boardEvents.push({
              kind: "post",
              target: channel,
              text,
              state: labels?.["goal.state"],
            });
          }
          return { id: msgId };
        },
        async reply(
          id: string,
          { text, labels }: { text: string; labels?: Record<string, string> },
        ) {
          boardEvents.push({ kind: "reply", target: id, text, state: labels?.["goal.state"] });
          return { id: `reply-${boardEvents.length}` };
        },
      });
      const boardHost = createLocalGoalsHost({
        dir: boardDir,
        board: makeBoard(),
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      const turn = {} as never;
      await Promise.all([
        boardHost.runOperation(
          "goal.create",
          { goal: "Board goal", budgetUsd: 3, startKey: "goal-board" },
          turn,
        ),
        boardHost.runOperation(
          "goal.create",
          { goal: "Board goal", budgetUsd: 3, startKey: "goal-board" },
          turn,
        ),
      ]);
      await boardHost.runOperation(
        "goal.budget.update",
        { slug: "goal-board", budgetUsd: 5 },
        turn,
      );
      const restartedHost = createLocalGoalsHost({
        dir: boardDir,
        board: makeBoard(),
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      await restartedHost.enforcement.halt("goal-board", "failed", "budget_exhausted");
      assert.equal(boardEvents.length, 3);
      assert.equal(boardEvents[0]?.kind, "post");
      assert.equal(boardEvents[0]?.state, "running");
      assert.equal(boardEvents[1]?.kind, "reply");
      assert.equal(boardEvents[1]?.target, "goal-thread:goal-board");
      assert.equal(boardEvents[2]?.kind, "reply");
      assert.equal(boardEvents[2]?.target, "goal-thread:goal-board");
      assert.equal(boardEvents[2]?.state, "failed");

      const serverAssignedThreads = new Map<string, string>();
      let postCalls = 0;
      let dropResponseOnce = true;
      const serverBoard = {
        async post(
          _channel: string,
          input: { id?: string; text: string; labels?: Record<string, string> },
        ) {
          postCalls += 1;
          const key = input.id ?? `auto-${postCalls}`;
          let rootId = serverAssignedThreads.get(key);
          if (!rootId) {
            rootId = `msg_board_root_${serverAssignedThreads.size + 1}`;
            serverAssignedThreads.set(key, rootId);
          }
          if (dropResponseOnce) {
            dropResponseOnce = false;
            throw new Error("Lost response after Board accepted post");
          }
          return { id: rootId };
        },
        async reply(id: string, input: { text: string; labels?: Record<string, string> }) {
          boardEvents.push({
            kind: "reply",
            target: id,
            text: input.text,
            state: input.labels?.["goal.state"],
          });
          return { id: "reply-recovered" };
        },
      };
      const flakyHost1 = createLocalGoalsHost({
        dir: boardDir,
        board: serverBoard,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      await assert.rejects(
        () =>
          flakyHost1.runOperation(
            "goal.create",
            { goal: "Recoverable goal", budgetUsd: 2, startKey: "goal-recover" },
            turn,
          ),
        /Lost response after Board accepted post/u,
      );
      const recoveryHost2 = createLocalGoalsHost({
        dir: boardDir,
        board: serverBoard,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      await recoveryHost2.runOperation(
        "goal.create",
        { goal: "Recoverable goal", budgetUsd: 2, startKey: "goal-recover" },
        turn,
      );
      const postCallsAfterRecovery = postCalls;
      await recoveryHost2.runOperation(
        "goal.create",
        { goal: "Recoverable goal", budgetUsd: 2, startKey: "goal-recover" },
        turn,
      );
      assert.equal(postCalls, postCallsAfterRecovery);
      await recoveryHost2.runOperation("goal.stop", { slug: "goal-recover" }, turn);
      assert.equal(boardEvents.at(-1)?.kind, "reply");
      assert.equal(boardEvents.at(-1)?.target, "msg_board_root_1");
    } finally {
      await rm(boardDir, { recursive: true, force: true });
    }

    const libsqlDir = await mkdtemp(join(tmpdir(), "eve-goals-libsql-"));
    try {
      const dbPath = join(libsqlDir, "libsql.sqlite");
      const openClient = (failNextUpdate?: { fail: boolean }): LibsqlClient => {
        const db = new DatabaseSync(dbPath);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
        const execSql = async (
          stmt: string | { sql: string; args?: Array<string | number | null> },
        ) => {
          if (typeof stmt === "string") {
            if (/^\s*(SELECT|PRAGMA\s+table_info)\b/iu.test(stmt)) {
              return { rows: db.prepare(stmt).all() as Array<Record<string, unknown>> };
            }
            db.exec(stmt);
            return { rows: [] };
          }
          if (failNextUpdate?.fail && stmt.sql.includes("INSERT OR IGNORE INTO goal_usage_keys")) {
            failNextUpdate.fail = false;
            throw new Error("Simulated interrupted write");
          }
          const prepared = db.prepare(stmt.sql);
          const args = stmt.args ?? [];
          if (/^\s*SELECT\b|\bRETURNING\b/iu.test(stmt.sql)) {
            return { rows: prepared.all(...args) as Array<Record<string, unknown>> };
          }
          prepared.run(...args);
          return { rows: [] };
        };
        return {
          execute: execSql,
          async transaction() {
            db.exec("BEGIN IMMEDIATE");
            return {
              execute: execSql,
              async commit() {
                db.exec("COMMIT");
              },
              async rollback() {
                db.exec("ROLLBACK");
              },
            };
          },
        };
      };

      const failFlag = { fail: true };
      const clientA = createLibsqlGoalStore(openClient(failFlag));
      const clientB = createLibsqlGoalStore(openClient());
      const baseClient = openClient();
      let failNextTx = true;
      const flakyLibsqlStore = createLibsqlGoalStore({
        execute: baseClient.execute,
        async transaction(mode) {
          if (failNextTx) {
            failNextTx = false;
            throw new Error("SQLITE_BUSY: database is locked");
          }
          return baseClient.transaction(mode);
        },
      });
      await assert.rejects(
        () => flakyLibsqlStore.halt("goal-libsql", "canceled", "transient"),
        /SQLITE_BUSY/u,
      );
      const unrelated = await flakyLibsqlStore.create({
        slug: "goal-unrelated",
        goal: "Unrelated goal",
        ownerUserId: "u1",
        budgetUsdMicros: 1_000_000,
        kickoffThread: "goal-thread:goal-unrelated",
      });
      const haltedUnrelated = await flakyLibsqlStore.halt(unrelated.slug, "canceled", "user_stop");
      assert.equal(haltedUnrelated?.state, "canceled");
      await clientA.create({
        slug: "goal-libsql",
        goal: "Libsql goal",
        ownerUserId: "u1",
        budgetUsdMicros: 4_000_000,
      });
      await assert.rejects(
        () =>
          clientA.recordUsage({
            idempotencyKey: "ls-1",
            goalSlug: "goal-libsql",
            sessionId: "s1",
            costUsdMicros: 750_000,
          }),
        /Simulated interrupted write/u,
      );
      assert.equal((await clientA.get("goal-libsql"))?.spentUsdMicros, 0);

      await clientA.recordUsage({
        idempotencyKey: "ls-1",
        goalSlug: "goal-libsql",
        sessionId: "s1",
        costUsdMicros: 750_000,
      });
      await clientB.recordUsage({
        idempotencyKey: "ls-2",
        goalSlug: "goal-libsql",
        sessionId: "s2",
        costUsdMicros: 750_000,
      });
      assert.equal((await clientA.get("goal-libsql"))?.spentUsdMicros, 1_500_000);

      const reopened = createLibsqlGoalStore(openClient());
      const replay = await reopened.recordUsage({
        idempotencyKey: "ls-1",
        goalSlug: "goal-libsql",
        sessionId: "s1",
        costUsdMicros: 750_000,
      });
      assert.equal(replay.applied, false);
      assert.equal((await reopened.get("goal-libsql"))?.spentUsdMicros, 1_500_000);

      await clientA.create({
        slug: "goal-threshold",
        goal: "Threshold crossing",
        ownerUserId: "u1",
        budgetUsdMicros: 1_000_000,
      });
      await clientA.recordUsage({
        idempotencyKey: "seed-400k",
        goalSlug: "goal-threshold",
        sessionId: "s1",
        costUsdMicros: 400_000,
      });
      const [c1, c2] = await Promise.all([
        clientA.recordUsage({
          idempotencyKey: "step-1",
          goalSlug: "goal-threshold",
          sessionId: "s1",
          costUsdMicros: 100_000,
        }),
        clientB.recordUsage({
          idempotencyKey: "step-2",
          goalSlug: "goal-threshold",
          sessionId: "s2",
          costUsdMicros: 100_000,
        }),
      ]);
      const crossings = [c1, c2].flatMap((r) =>
        crossedSpendThresholds(r.previousSpentUsdMicros, r.spentUsdMicros, r.budgetUsdMicros),
      );
      assert.deepEqual(crossings, [50]);

      const bigintBase = openClient();
      const bigintStore = createLibsqlGoalStore({
        transaction: bigintBase.transaction,
        async execute(stmt) {
          const res = await bigintBase.execute(stmt);
          if (typeof stmt !== "string" && stmt.sql.includes("balance_after_micros")) {
            return {
              rows: res.rows.map((r) => ({
                ...r,
                balance_after_micros: BigInt(Number(r.balance_after_micros)),
              })),
            };
          }
          return res;
        },
      });
      const bigintUsage = await bigintStore.recordUsage({
        idempotencyKey: "step-bigint",
        goalSlug: "goal-threshold",
        sessionId: "s1",
        costUsdMicros: 200_000,
      });
      assert.equal(bigintUsage.previousSpentUsdMicros, 600_000);
      assert.equal(bigintUsage.spentUsdMicros, 800_000);
    } finally {
      await rm(libsqlDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy JSON goals/sessions, upgrades 2-col libSQL schema, and fails closed on usage write error", async () => {
    const mkCtx = (id: string) => {
      const cancelled: string[] = [];
      return {
        cancelled,
        ctx: {
          session: { id },
          cancel(reason: string) {
            cancelled.push(reason);
          },
        },
      };
    };
    const legacyDir = await mkdtemp(join(tmpdir(), "eve-goals-legacy-json-"));
    try {
      await writeFile(
        join(legacyDir, "goal-legacy-canceled.json"),
        JSON.stringify({
          record: {
            slug: "goal-legacy-canceled",
            goal: "Legacy canceled goal",
            state: "canceled",
            ownerUserId: "u1",
            teamId: "t1",
            scopeId: "sc1",
            kickoffThread: "thread-legacy-1",
            budgetUsdMicros: 1_000_000,
            spentUsdMicros: 200_000,
            deadlineAt: null,
            reason: "user_stop",
            repo: null,
            metricCmd: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          seq: 1,
          events: [
            {
              seq: 1,
              recordedAt: "2026-01-01T00:00:00.000Z",
              event: { type: "created", goal: "Legacy canceled goal" },
            },
          ],
          usageKeys: ["legacy-key-1"],
        }),
        "utf8",
      );
      await writeFile(
        join(legacyDir, "goal-legacy-expired.json"),
        JSON.stringify({
          record: {
            slug: "goal-legacy-expired",
            goal: "Legacy expired goal",
            state: "running",
            ownerUserId: "u1",
            teamId: "t1",
            scopeId: "sc1",
            kickoffThread: "thread-legacy-2",
            budgetUsdMicros: 1_000_000,
            spentUsdMicros: 100_000,
            deadlineAt: "2025-01-01T00:00:00.000Z",
            reason: null,
            repo: null,
            metricCmd: null,
            createdAt: "2025-01-01T00:00:00.000Z",
            updatedAt: "2025-01-01T00:00:00.000Z",
          },
          seq: 0,
          events: [],
          usageKeys: ["legacy-exp-1"],
        }),
        "utf8",
      );
      await writeFile(
        join(legacyDir, "_sessions.json"),
        JSON.stringify({
          sessions: {
            "worker-legacy-canceled": { goalSlug: "goal-legacy-canceled" },
            "worker-legacy-expired": { goalSlug: "goal-legacy-expired" },
          },
        }),
        "utf8",
      );
      const migratedStore = createFileGoalStore(legacyDir);
      assert.equal((await migratedStore.get("goal-legacy-canceled"))?.state, "canceled");
      assert.equal(
        (await migratedStore.findSession("worker-legacy-canceled"))?.goalSlug,
        "goal-legacy-canceled",
      );
      assert.equal((await migratedStore.listEvents("goal-legacy-canceled")).length, 1);
      const replayCheck = await migratedStore.recordUsage({
        idempotencyKey: "legacy-key-1",
        goalSlug: "goal-legacy-canceled",
        sessionId: "worker-legacy-canceled",
        costUsdMicros: 100_000,
      });
      assert.equal(replayCheck.applied, false);
      assert.equal(replayCheck.spentUsdMicros, 200_000);

      const legacyHost = createLocalGoalsHost({
        store: migratedStore,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
      });
      const legacyHook = createGoalHook(() => legacyHost.enforcement);
      const onModelRequested = legacyHook.events["model.requested"];
      assert.ok(onModelRequested);
      const canceledTurn = mkCtx("worker-legacy-canceled");
      await onModelRequested({} as never, canceledTurn.ctx as never);
      assert.deepEqual(canceledTurn.cancelled, ["goal_halted"]);
      const expiredTurn = mkCtx("worker-legacy-expired");
      await onModelRequested({} as never, expiredTurn.ctx as never);
      assert.deepEqual(expiredTurn.cancelled, ["timeout"]);
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }

    const upgradeDir = await mkdtemp(join(tmpdir(), "eve-goals-libsql-upgrade-"));
    try {
      const dbPath = join(upgradeDir, "old.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE goals (
          slug TEXT PRIMARY KEY,
          goal TEXT NOT NULL,
          state TEXT NOT NULL,
          owner_user_id TEXT NOT NULL,
          team_id TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          kickoff_thread TEXT NOT NULL,
          budget_usd_micros INTEGER NOT NULL,
          spent_usd_micros INTEGER NOT NULL,
          deadline_at TEXT,
          reason TEXT,
          repo TEXT,
          metric_cmd TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE goal_usage_keys (
          goal_slug TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          PRIMARY KEY (goal_slug, idempotency_key)
        );
      `);
      const upgradeClient: LibsqlClient = {
        async execute(stmt) {
          if (typeof stmt === "string") {
            if (/^\s*(SELECT|PRAGMA\s+table_info)\b/iu.test(stmt)) {
              return { rows: db.prepare(stmt).all() as Array<Record<string, unknown>> };
            }
            db.exec(stmt);
            return { rows: [] };
          }
          const prepared = db.prepare(stmt.sql);
          const args = stmt.args ?? [];
          if (/^\s*SELECT\b|\bRETURNING\b/iu.test(stmt.sql)) {
            return { rows: prepared.all(...args) as Array<Record<string, unknown>> };
          }
          prepared.run(...args);
          return { rows: [] };
        },
        async transaction() {
          db.exec("BEGIN IMMEDIATE");
          return {
            execute: upgradeClient.execute,
            async commit() {
              db.exec("COMMIT");
            },
            async rollback() {
              db.exec("ROLLBACK");
            },
          };
        },
      };
      const upgradedStore = createLibsqlGoalStore(upgradeClient);
      await upgradedStore.create({
        slug: "goal-upgraded",
        goal: "Upgraded libSQL goal",
        ownerUserId: "u1",
        budgetUsdMicros: 500_000,
      });
      const rec = await upgradedStore.recordUsage({
        idempotencyKey: "upg-1",
        goalSlug: "goal-upgraded",
        sessionId: "s-upg",
        costUsdMicros: 600_000,
      });
      assert.equal(rec.applied, true);
      assert.equal(rec.spentUsdMicros, 600_000);
      assert.equal((await upgradedStore.get("goal-upgraded"))?.spentUsdMicros, 600_000);

      let dropTriggerSeen = false;
      const guardedClient: LibsqlClient = {
        async execute(stmt) {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          if (/DROP\s+TRIGGER/iu.test(sql)) dropTriggerSeen = true;
          return upgradeClient.execute(stmt);
        },
        transaction: upgradeClient.transaction,
      };
      const secondStore = createLibsqlGoalStore(guardedClient);
      const [r1, r2] = await Promise.all([
        secondStore.recordUsage({
          idempotencyKey: "upg-concurrent-1",
          goalSlug: "goal-upgraded",
          sessionId: "s-upg",
          costUsdMicros: 150_000,
        }),
        upgradedStore.recordUsage({
          idempotencyKey: "upg-concurrent-2",
          goalSlug: "goal-upgraded",
          sessionId: "s-upg",
          costUsdMicros: 250_000,
        }),
      ]);
      assert.equal(dropTriggerSeen, false);
      assert.equal(r1.applied, true);
      assert.equal(r2.applied, true);
      assert.equal((await upgradedStore.get("goal-upgraded"))?.spentUsdMicros, 1_000_000);

      const failStore = createMemoryGoalStore();
      await failStore.create({
        slug: "goal-fail-closed",
        goal: "Fail closed on write error",
        ownerUserId: "u1",
        budgetUsdMicros: 1_000_000,
      });
      await failStore.registerSession("worker-err", "goal-fail-closed");
      let outage = false;
      const throwingStore = {
        ...failStore,
        async recordUsage(u: Parameters<typeof failStore.recordUsage>[0]) {
          if (outage) throw new Error("Simulated ledger write outage");
          return failStore.recordUsage(u);
        },
        async settleSession(sid: string, outcome: string) {
          if (outage) throw new Error("Simulated settleSession write outage");
          return failStore.settleSession(sid, outcome);
        },
        async halt(slug: string, terminal: Parameters<typeof failStore.halt>[1], reason: string) {
          if (outage) throw new Error("Simulated halt write outage");
          return failStore.halt(slug, terminal, reason);
        },
      };
      let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
      const failHost = createLocalGoalsHost({
        store: throwingStore,
        now: () => new Date(clockMs),
      });
      const failHook = createGoalHook(() => failHost.enforcement);
      const onUsage = failHook.events["usage.recorded"];
      const onModel = failHook.events["model.requested"];
      const onModelRetried = failHook.events["model.retried"];
      assert.ok(onUsage && onModel && onModelRetried);

      await failStore.registerSession("worker-b", "goal-fail-closed");
      const parallelA = mkCtx("worker-err");
      const parallelB = mkCtx("worker-b");
      await onModel({} as never, parallelA.ctx as never);
      await onModel({} as never, parallelB.ctx as never);
      assert.deepEqual(parallelA.cancelled, []);
      assert.deepEqual(parallelB.cancelled, []);
      await onUsage(
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.1,
            },
          },
        } as never,
        { ...parallelA.ctx, occurrence: { idempotencyKey: "par-a" } } as never,
      );
      await onUsage(
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.15,
            },
          },
        } as never,
        { ...parallelB.ctx, occurrence: { idempotencyKey: "par-b" } } as never,
      );
      assert.equal((await failStore.get("goal-fail-closed"))?.spentUsdMicros, 250_000);

      const secondHost = createLocalGoalsHost({
        store: throwingStore,
        now: () => new Date(clockMs),
      });
      const secondHook = createGoalHook(() => secondHost.enforcement);
      const secondOnModel = secondHook.events["model.requested"];
      const secondOnModelSettled = secondHook.events["model.settled"];
      const secondOnUsage = secondHook.events["usage.recorded"];
      const secondOnSettled = secondHook.events["turn.settled"];
      assert.ok(secondOnModel && secondOnModelSettled && secondOnUsage && secondOnSettled);

      await failStore.registerSession("worker-xproc", "goal-fail-closed");
      const xprocStart = mkCtx("worker-xproc");
      await onModel({ scope: { runId: "run-xproc" } } as never, xprocStart.ctx as never);
      assert.deepEqual(xprocStart.cancelled, []);
      await secondOnUsage(
        {
          type: "usage.recorded",
          scope: { runId: "run-xproc" },
          data: {
            kind: "model",
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.05,
            },
          },
        } as never,
        { ...xprocStart.ctx, occurrence: { idempotencyKey: "xproc-1" } } as never,
      );
      const xprocNext = mkCtx("worker-xproc");
      await secondOnModel({ scope: { runId: "run-xproc-2" } } as never, xprocNext.ctx as never);
      assert.deepEqual(xprocNext.cancelled, []);
      await secondOnSettled({ data: { outcome: "failed" } } as never, xprocNext.ctx as never);
      const xprocAfterNoUsage = mkCtx("worker-xproc");
      await secondOnModel(
        { scope: { turnId: "turn-steer", runId: "run-xproc-3" } } as never,
        xprocAfterNoUsage.ctx as never,
      );
      assert.deepEqual(xprocAfterNoUsage.cancelled, []);
      const steeredNext = mkCtx("worker-xproc");
      await secondOnModel(
        { scope: { turnId: "turn-steer", runId: "run-xproc-4" } } as never,
        steeredNext.ctx as never,
      );
      assert.deepEqual(steeredNext.cancelled, []);
      await secondOnSettled({ data: { outcome: "completed" } } as never, steeredNext.ctx as never);

      const userStopTurn = mkCtx("worker-xproc");
      await secondOnModel(
        { scope: { turnId: "turn-stop", runId: "run-stop" } } as never,
        userStopTurn.ctx as never,
      );
      await secondOnModelSettled(
        {
          scope: { turnId: "turn-stop", runId: "run-stop" },
          data: { outcome: "interrupted" },
        } as never,
        userStopTurn.ctx as never,
      );
      await secondOnSettled({ data: { outcome: "cancelled" } } as never, userStopTurn.ctx as never);
      const afterUserStop = mkCtx("worker-xproc");
      await secondOnModel(
        { scope: { turnId: "turn-after-stop" } } as never,
        afterUserStop.ctx as never,
      );
      assert.deepEqual(afterUserStop.cancelled, []);
      await secondOnModelSettled(
        { scope: { turnId: "turn-after-stop" }, data: { outcome: "abandoned" } } as never,
        afterUserStop.ctx as never,
      );
      await secondOnSettled(
        { data: { outcome: "cancelled" } } as never,
        afterUserStop.ctx as never,
      );
      const afterClear = mkCtx("worker-xproc");
      await secondOnModel(
        { scope: { turnId: "turn-after-clear" } } as never,
        afterClear.ctx as never,
      );
      assert.deepEqual(afterClear.cancelled, []);
      await secondOnSettled({ data: { outcome: "completed" } } as never, afterClear.ctx as never);
      assert.equal((await failStore.get("goal-fail-closed"))?.state, "running");

      for (let i = 0; i < 100; i++) {
        await failStore.appendEvent("goal-fail-closed", { type: "history", data: { i } });
      }
      let listEventsCalls = 0;
      const countingStore = {
        ...throwingStore,
        async listEvents(slug: string) {
          listEventsCalls++;
          return failStore.listEvents(slug);
        },
      };
      const boundedHost = createLocalGoalsHost({ store: countingStore });
      const boundedHook = createGoalHook(() => boundedHost.enforcement);
      const boundedOnModel = boundedHook.events["model.requested"];
      assert.ok(boundedOnModel);
      const boundedTurn = mkCtx("worker-xproc");
      await boundedOnModel({} as never, boundedTurn.ctx as never);
      assert.deepEqual(boundedTurn.cancelled, []);
      assert.equal(listEventsCalls, 0);

      const dispatchedTurn = mkCtx("worker-err");
      await onModel({} as never, dispatchedTurn.ctx as never);
      assert.deepEqual(dispatchedTurn.cancelled, []);

      outage = true;
      const errTurn = mkCtx("worker-err");
      await onUsage(
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.25,
            },
          },
        } as never,
        { ...errTurn.ctx, occurrence: { idempotencyKey: "err-key-1" } } as never,
      );
      assert.deepEqual(errTurn.cancelled, ["usage_accounting_failed"]);

      outage = false;
      const errTurnCtx = mkCtx("worker-err");
      await secondOnSettled(
        { data: { outcome: "canceled", reason: "usage_accounting_failed" } } as never,
        errTurnCtx.ctx as never,
      );
      const immediateRestart = mkCtx("worker-err");
      await secondOnModel({} as never, immediateRestart.ctx as never);
      assert.deepEqual(immediateRestart.cancelled, ["goal_halted"]);
      assert.equal((await failStore.get("goal-fail-closed"))?.state, "failed");

      await failStore.create({
        slug: "goal-req-first",
        goal: "Request-first restart",
        ownerUserId: "u1",
        budgetUsdMicros: 1_000_000,
      });
      await failStore.registerSession("worker-req-first", "goal-req-first");
      const reqFirstStart = mkCtx("worker-req-first");
      await onModel({ scope: { turnId: "turn-1" } } as never, reqFirstStart.ctx as never);
      assert.deepEqual(reqFirstStart.cancelled, []);
      outage = true;
      await onUsage(
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.25,
            },
          },
        } as never,
        { ...reqFirstStart.ctx, occurrence: { idempotencyKey: "req-first-1" } } as never,
      );
      outage = false;
      const reqFirstNext = mkCtx("worker-req-first");
      await secondOnModel({ scope: { turnId: "turn-2" } } as never, reqFirstNext.ctx as never);
      assert.deepEqual(reqFirstNext.cancelled, ["usage_accounting_failed"]);
      assert.equal((await failStore.get("goal-req-first"))?.state, "failed");

      await failStore.create({
        slug: "goal-exp-other",
        goal: "Expired other worker",
        ownerUserId: "u1",
        budgetUsdMicros: 1_000_000,
      });
      await failStore.registerSession("worker-exp-a", "goal-exp-other");
      await failStore.registerSession("worker-exp-b", "goal-exp-other");
      const expStartA = mkCtx("worker-exp-a");
      await onModel({ scope: { turnId: "turn-exp-a" } } as never, expStartA.ctx as never);
      assert.deepEqual(expStartA.cancelled, []);
      clockMs += 9 * 60_000;
      const expRetryA = mkCtx("worker-exp-a");
      await onModelRetried({ scope: { turnId: "turn-exp-a" } } as never, expRetryA.ctx as never);
      clockMs += 2 * 60_000;
      const expLiveB = mkCtx("worker-exp-b");
      await secondOnModel({ scope: { turnId: "turn-exp-b-1" } } as never, expLiveB.ctx as never);
      assert.deepEqual(expLiveB.cancelled, []);
      await secondOnSettled({ data: { outcome: "completed" } } as never, expLiveB.ctx as never);
      clockMs += 9 * 60_000;
      const expOtherB = mkCtx("worker-exp-b");
      await secondOnModel({ scope: { turnId: "turn-exp-b-2" } } as never, expOtherB.ctx as never);
      assert.deepEqual(expOtherB.cancelled, ["usage_accounting_failed"]);
      assert.equal((await failStore.get("goal-exp-other"))?.state, "failed");

      await failStore.settleSession("worker-err", "usage_accounting_failed");
      await onModelRetried({} as never, mkCtx("worker-err").ctx as never);
      assert.equal((await failStore.findSession("worker-err"))?.outcome, "usage_accounting_failed");

      const ctrlStore = createMemoryGoalStore();
      const ctrlHost = createLocalGoalsHost({ store: ctrlStore });
      const ctrlHook = createGoalHook(() => ctrlHost.enforcement);
      const ctrlOnModel = ctrlHook.events["model.requested"];
      const ctrlOnSettled = ctrlHook.events["turn.settled"];
      assert.ok(ctrlOnModel && ctrlOnSettled);
      await ctrlHost.runOperation(
        "goal.create",
        { goal: "Same-session controller", budgetUsd: 5, startKey: "goal-same-ctrl" },
        { sessionId: "ctrl-session" } as never,
      );
      await ctrlStore.registerSession("dispatched-worker", "goal-same-ctrl");
      await ctrlHost.runOperation("goal.stop", { slug: "goal-same-ctrl" }, {
        sessionId: "ctrl-session",
      } as never);
      const ctrlSameTurn = mkCtx("ctrl-session");
      await ctrlOnModel({} as never, ctrlSameTurn.ctx as never);
      assert.deepEqual(ctrlSameTurn.cancelled, []);
      await ctrlOnSettled({ data: { outcome: "completed" } } as never, ctrlSameTurn.ctx as never);
      const ctrlNextTurn = mkCtx("ctrl-session");
      await ctrlOnModel({} as never, ctrlNextTurn.ctx as never);
      assert.deepEqual(ctrlNextTurn.cancelled, []);
      const workerFollowup = mkCtx("dispatched-worker");
      await ctrlOnModel({} as never, workerFollowup.ctx as never);
      assert.deepEqual(workerFollowup.cancelled, ["goal_halted"]);

      await ctrlHost.runOperation(
        "goal.create",
        { goal: "Worker cannot self-exempt", budgetUsd: 5, startKey: "goal-worker-self-stop" },
        { sessionId: "owner-session" } as never,
      );
      await ctrlStore.registerSession("rogue-worker", "goal-worker-self-stop");
      await ctrlHost.runOperation(
        "goal.create",
        { goal: "Worker replay startKey", budgetUsd: 5, startKey: "goal-worker-self-stop" },
        { sessionId: "rogue-worker" } as never,
      );
      await ctrlHost.runOperation("goal.stop", { slug: "goal-worker-self-stop" }, {
        sessionId: "rogue-worker",
      } as never);
      const rogueFollowup = mkCtx("rogue-worker");
      await ctrlOnModel({} as never, rogueFollowup.ctx as never);
      assert.deepEqual(rogueFollowup.cancelled, ["goal_halted"]);

      await ctrlHost.runOperation(
        "goal.create",
        { goal: "Goal A", budgetUsd: 5, startKey: "goal-seq-a" },
        { sessionId: "multi-session" } as never,
      );
      await ctrlHost.runOperation(
        "goal.create",
        { goal: "Goal B", budgetUsd: 5, startKey: "goal-seq-b" },
        { sessionId: "multi-session" } as never,
      );
      await ctrlHost.runOperation("goal.stop", { slug: "goal-seq-a" }, {
        sessionId: "multi-session",
      } as never);
      assert.notEqual((await ctrlStore.findSession("multi-session"))?.outcome, "controller_halted");

      let failFirstPost = true;
      const flakyBoardStore = createMemoryGoalStore();
      const flakyBoardHost = createLocalGoalsHost({
        store: flakyBoardStore,
        transport: {
          async post() {
            if (failFirstPost) {
              failFirstPost = false;
              throw new Error("Transient Board post failure");
            }
            return { id: "thread-recovered" };
          },
          async reply() {
            return { id: "reply-1" };
          },
        },
      });
      await assert.rejects(
        () =>
          flakyBoardHost.runOperation(
            "goal.create",
            { goal: "Flaky delivery", budgetUsd: 5, startKey: "goal-flaky-post" },
            { sessionId: "creator-flaky" } as never,
          ),
        /Transient Board post failure/u,
      );
      await flakyBoardHost.runOperation(
        "goal.create",
        { goal: "Flaky delivery", budgetUsd: 5, startKey: "goal-flaky-post" },
        { sessionId: "creator-flaky" } as never,
      );
      assert.equal(
        (await flakyBoardStore.findSession("creator-flaky"))?.goalSlug,
        "goal-flaky-post",
      );
      const creatorEvents = (await flakyBoardStore.listEvents("goal-flaky-post")).filter(
        (e) => e.event.type === "creator_session",
      );
      assert.equal(creatorEvents.length, 1);
      assert.equal(creatorEvents[0]?.event.data?.sessionId, "creator-flaky");

      await Promise.all([
        ctrlHost.runOperation(
          "goal.create",
          { goal: "Race", budgetUsd: 5, startKey: "goal-creator-race" },
          { sessionId: "race-a" } as never,
        ),
        ctrlHost.runOperation(
          "goal.create",
          { goal: "Race", budgetUsd: 5, startKey: "goal-creator-race" },
          { sessionId: "race-b" } as never,
        ),
      ]);
      const raceCreators = (await ctrlStore.listEvents("goal-creator-race")).filter(
        (e) => e.event.type === "creator_session",
      );
      assert.equal(raceCreators.length, 1);
    } finally {
      await rm(upgradeDir, { recursive: true, force: true });
    }
  });

  it("releases creator session instead of ending it on external halt, deadline, budget, and unmetered usage", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const store = createMemoryGoalStore(() => new Date(nowMs));
    const host = createLocalGoalsHost({ store, now: () => new Date(nowMs) });
    const hook = createGoalHook(() => host.enforcement);
    const onModel = hook.events["model.requested"];
    const onUsage = hook.events["usage.recorded"];
    assert.ok(onModel && onUsage);

    const mkSessionCtx = (sessionId: string) => {
      const cancelled: string[] = [];
      const ended: string[] = [];
      return {
        cancelled,
        ended,
        ctx: {
          session: { id: sessionId },
          cancel(reason: string) {
            cancelled.push(reason);
          },
          end(reason: string) {
            ended.push(reason);
          },
        },
      };
    };

    await host.runOperation(
      "goal.create",
      { goal: "External stop test", budgetUsd: 5, startKey: "goal-ext-stop" },
      { sessionId: "creator-ext" } as never,
    );
    await store.registerSession("worker-ext", "goal-ext-stop");
    await host.runOperation("goal.stop", { slug: "goal-ext-stop" }, {
      sessionId: "other-controller",
    } as never);

    const creatorAfterStop = mkSessionCtx("creator-ext");
    await onModel({} as never, creatorAfterStop.ctx as never);
    assert.deepEqual(creatorAfterStop.cancelled, []);
    assert.deepEqual(creatorAfterStop.ended, []);
    assert.equal((await store.findSession("creator-ext"))?.outcome, "controller_halted");

    const workerAfterStop = mkSessionCtx("worker-ext");
    await onModel({} as never, workerAfterStop.ctx as never);
    assert.deepEqual(workerAfterStop.cancelled, ["goal_halted"]);
    assert.deepEqual(workerAfterStop.ended, ["goal_halted"]);

    await host.runOperation(
      "goal.create",
      { goal: "Deadline test", budgetUsd: 5, startKey: "goal-ext-deadline", timeoutSec: 60 },
      { sessionId: "creator-deadline" } as never,
    );
    await store.registerSession("worker-deadline", "goal-ext-deadline");
    nowMs += 120_000;

    const creatorAtDeadline = mkSessionCtx("creator-deadline");
    await onModel({} as never, creatorAtDeadline.ctx as never);
    assert.deepEqual(creatorAtDeadline.cancelled, ["timeout"]);
    assert.deepEqual(creatorAtDeadline.ended, []);
    assert.equal((await store.findSession("creator-deadline"))?.outcome, "controller_halted");
    assert.equal((await store.get("goal-ext-deadline"))?.state, "failed");

    const creatorAfterDeadline = mkSessionCtx("creator-deadline");
    await onModel({} as never, creatorAfterDeadline.ctx as never);
    assert.deepEqual(creatorAfterDeadline.cancelled, []);
    assert.deepEqual(creatorAfterDeadline.ended, []);

    const workerAtDeadline = mkSessionCtx("worker-deadline");
    await onModel({} as never, workerAtDeadline.ctx as never);
    assert.deepEqual(workerAtDeadline.cancelled, ["goal_halted"]);
    assert.deepEqual(workerAtDeadline.ended, ["goal_halted"]);

    await host.runOperation(
      "goal.create",
      { goal: "Budget test", budgetUsd: 1, startKey: "goal-ext-budget" },
      { sessionId: "creator-budget" } as never,
    );
    await store.registerSession("worker-budget", "goal-ext-budget");
    const workerSpend = mkSessionCtx("worker-budget");
    await onUsage(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "r-b1" }, usage: { costUsd: 1.1 } },
      } as never,
      { ...workerSpend.ctx, occurrence: { idempotencyKey: "k-b1" } } as never,
    );
    assert.deepEqual(workerSpend.cancelled, ["budget_exhausted"]);
    assert.deepEqual(workerSpend.ended, ["budget_exhausted"]);

    const creatorAtBudget = mkSessionCtx("creator-budget");
    await onModel({} as never, creatorAtBudget.ctx as never);
    assert.deepEqual(creatorAtBudget.cancelled, []);
    assert.deepEqual(creatorAtBudget.ended, []);

    await host.runOperation(
      "goal.create",
      { goal: "Unmetered creator test", budgetUsd: 1, startKey: "goal-ext-unmetered" },
      { sessionId: "creator-unmetered" } as never,
    );
    const creatorUnmetered = mkSessionCtx("creator-unmetered");
    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { runId: "r-u1" },
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      } as never,
      { ...creatorUnmetered.ctx, occurrence: { idempotencyKey: "k-u1" } } as never,
    );
    assert.deepEqual(creatorUnmetered.cancelled, ["unmetered_usage"]);
    assert.deepEqual(creatorUnmetered.ended, []);
    assert.equal((await store.get("goal-ext-unmetered"))?.state, "failed");

    const creatorAfterUnmetered = mkSessionCtx("creator-unmetered");
    await onModel({} as never, creatorAfterUnmetered.ctx as never);
    assert.deepEqual(creatorAfterUnmetered.cancelled, []);
    assert.deepEqual(creatorAfterUnmetered.ended, []);
  });

  it("clears stale session outcome when rebinding durable file and libSQL sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-rebind-"));
    try {
      const fileStore = createFileGoalStore(dir);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(":memory:");
      const client: LibsqlClient = {
        async execute(stmt) {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          const args = typeof stmt === "string" ? [] : (stmt.args ?? []);
          const prepared = db.prepare(sql);
          const trimmed = sql.trimStart().toUpperCase();
          if (
            trimmed.startsWith("SELECT") ||
            trimmed.startsWith("PRAGMA") ||
            trimmed.includes("RETURNING")
          ) {
            return { rows: prepared.all(...args) as Array<Record<string, unknown>> };
          }
          prepared.run(...args);
          return { rows: [] };
        },
        async transaction() {
          db.exec("BEGIN IMMEDIATE");
          return {
            execute: (stmt) => client.execute(stmt),
            async commit() {
              db.exec("COMMIT");
            },
            async rollback() {
              db.exec("ROLLBACK");
            },
          };
        },
      };
      const libsqlStore = createLibsqlGoalStore(client);

      for (const store of [fileStore, libsqlStore]) {
        await store.create({
          slug: "goal-rebind-old",
          goal: "Old",
          ownerUserId: "local",
          budgetUsdMicros: 1_000_000,
        });
        await store.create({
          slug: "goal-rebind-new",
          goal: "New",
          ownerUserId: "local",
          budgetUsdMicros: 1_000_000,
        });
        await store.registerSession("rebound-worker", "goal-rebind-old");
        await store.settleSession("rebound-worker", "controller_halted");
        await store.registerSession("rebound-worker", "goal-rebind-new");

        const found = await store.findSession("rebound-worker");
        assert.equal(found?.goalSlug, "goal-rebind-new");
        assert.equal(found?.outcome, undefined);

        await store.halt("goal-rebind-new", "canceled", "stopped");
        const host = createLocalGoalsHost({ store });
        const hook = createGoalHook(() => host.enforcement);
        const onModel = hook.events["model.requested"];
        assert.ok(onModel);
        const cancelled: string[] = [];
        await onModel(
          {} as never,
          {
            session: { id: "rebound-worker" },
            cancel(reason: string) {
              cancelled.push(reason);
            },
          } as never,
        );
        assert.deepEqual(cancelled, ["goal_halted"]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not double-charge delegated usage to the same goal", async () => {
    const store = createMemoryGoalStore();
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);
    const onUsage = hook.events["usage.recorded"];
    assert.ok(onUsage);

    await host.runOperation(
      "goal.create",
      { goal: "Delegated budget", budgetUsd: 1, startKey: "goal-delegated" },
      { sessionId: "parent-ctrl" } as never,
    );
    await store.registerSession("parent-ctrl::sub::delegate-call-1", "goal-delegated");

    const childCancelled: string[] = [];
    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { runId: "child-run-1" },
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        session: { id: "parent-ctrl::sub::delegate-call-1" },
        occurrence: { idempotencyKey: "occ-child-1" },
        cancel(reason: string) {
          childCancelled.push(reason);
        },
      } as never,
    );

    const parentCancelled: string[] = [];
    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { callId: "call_42" },
          childSessionId: "parent-ctrl::sub::delegate-call-1",
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        session: { id: "parent-ctrl" },
        occurrence: { idempotencyKey: "occ-parent-delegated-1" },
        cancel(reason: string) {
          parentCancelled.push(reason);
        },
      } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "delegated-late",
          childSessionId: "parent-ctrl::sub::delegate-call-1",
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        session: { id: "parent-ctrl" },
        occurrence: { idempotencyKey: "occ-parent-late-1" },
        cancel(reason: string) {
          parentCancelled.push(reason);
        },
      } as never,
    );

    assert.deepEqual(childCancelled, []);
    assert.deepEqual(parentCancelled, []);
    const record = await store.get("goal-delegated");
    assert.equal(record?.spentUsdMicros, 600_000);
    assert.equal(record?.state, "running");
  });

  it("keeps retry accounting fenced until the final attempt settles", async () => {
    let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
    const baseStore = createMemoryGoalStore(() => new Date(clockMs));
    let outage = false;
    const store = {
      ...baseStore,
      async recordUsage(u: Parameters<typeof baseStore.recordUsage>[0]) {
        if (outage) throw new Error("Simulated ledger outage");
        return baseStore.recordUsage(u);
      },
      async halt(slug: string, terminal: Parameters<typeof baseStore.halt>[1], reason: string) {
        if (outage) throw new Error("Simulated halt outage");
        return baseStore.halt(slug, terminal, reason);
      },
    };
    const host1 = createLocalGoalsHost({ store, now: () => new Date(clockMs) });
    const hook1 = createGoalHook(() => host1.enforcement);
    const onModel1 = hook1.events["model.requested"]!;
    const onRetried1 = hook1.events["model.retried"]!;
    const onSettled1 = hook1.events["model.settled"]!;
    const onUsage1 = hook1.events["usage.recorded"]!;

    await baseStore.create({
      slug: "goal-retry-fence",
      goal: "Retry fence",
      ownerUserId: "local",
      budgetUsdMicros: 5_000_000,
    });
    await baseStore.registerSession("worker-retry-a", "goal-retry-fence");
    await baseStore.registerSession("worker-retry-b", "goal-retry-fence");

    const mkCtx = (sessionId: string) => {
      const cancelled: string[] = [];
      return {
        cancelled,
        ctx: {
          session: { id: sessionId },
          cancel(reason: string) {
            cancelled.push(reason);
          },
        },
      };
    };

    const startA = mkCtx("worker-retry-a");
    await onModel1({ scope: { turnId: "t-retry" } } as never, startA.ctx as never);
    assert.deepEqual(startA.cancelled, []);

    clockMs += 60_000;
    await onRetried1(
      { scope: { turnId: "t-retry" }, data: { runId: "run-1", attempt: 0 } } as never,
      startA.ctx as never,
    );
    await onUsage1(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "run-1" }, usage: { costUsd: 0.1 } },
      } as never,
      { ...startA.ctx, occurrence: { idempotencyKey: "partial-1" } } as never,
    );
    assert.equal((await baseStore.get("goal-retry-fence"))?.spentUsdMicros, 100_000);
    assert.ok((await baseStore.findSession("worker-retry-a"))?.outcome?.startsWith("in_flight:"));

    outage = true;
    await onSettled1(
      { scope: { turnId: "t-retry" }, data: { runId: "run-1", outcome: "completed" } } as never,
      startA.ctx as never,
    );
    await onUsage1(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "run-1" }, usage: { costUsd: 0.2 } },
      } as never,
      { ...startA.ctx, occurrence: { idempotencyKey: "final-1" } } as never,
    );
    assert.deepEqual(startA.cancelled, ["usage_accounting_failed"]);

    outage = false;
    clockMs += 11 * 60_000;
    const host2 = createLocalGoalsHost({ store, now: () => new Date(clockMs) });
    const hook2 = createGoalHook(() => host2.enforcement);
    const otherB = mkCtx("worker-retry-b");
    await hook2.events["model.requested"]!(
      { scope: { turnId: "t-other" } } as never,
      otherB.ctx as never,
    );
    assert.deepEqual(otherB.cancelled, ["usage_accounting_failed"]);
    assert.equal((await baseStore.get("goal-retry-fence"))?.state, "failed");
  });

  it("fences unmetered goals fail-closed when persisting the halt fails transiently", async () => {
    let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
    const baseStore = createMemoryGoalStore(() => new Date(clockMs));
    let haltOutage = false;
    const store = {
      ...baseStore,
      async halt(slug: string, terminal: Parameters<typeof baseStore.halt>[1], reason: string) {
        if (haltOutage) throw new Error("Simulated transient halt failure");
        return baseStore.halt(slug, terminal, reason);
      },
    };
    const host = createLocalGoalsHost({ store, now: () => new Date(clockMs) });
    const hook = createGoalHook(() => host.enforcement);
    const onModel = hook.events["model.requested"]!;
    const onUsage = hook.events["usage.recorded"]!;

    await baseStore.create({
      slug: "goal-unm-fence",
      goal: "Unmetered fence",
      ownerUserId: "local",
      budgetUsdMicros: 5_000_000,
    });
    await baseStore.registerSession("worker-unm-1", "goal-unm-fence");
    await baseStore.registerSession("worker-unm-2", "goal-unm-fence");

    const mkCtx = (sessionId: string) => {
      const cancelled: string[] = [];
      return {
        cancelled,
        ctx: {
          session: { id: sessionId },
          cancel(reason: string) {
            cancelled.push(reason);
          },
        },
      };
    };

    const w1 = mkCtx("worker-unm-1");
    await onModel({ scope: { turnId: "t-u1" } } as never, w1.ctx as never);

    haltOutage = true;
    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { runId: "r-unm-1" },
          usage: { inputTokens: 200, outputTokens: 50 },
        },
      } as never,
      { ...w1.ctx, occurrence: { idempotencyKey: "occ-unm-1" } } as never,
    );
    assert.deepEqual(w1.cancelled, ["unmetered_usage"]);
    assert.equal((await baseStore.get("goal-unm-fence"))?.state, "running");
    assert.ok((await baseStore.findSession("worker-unm-1"))?.outcome?.startsWith("in_flight:"));

    haltOutage = false;
    const w2 = mkCtx("worker-unm-2");
    await onModel({ scope: { turnId: "t-u2" } } as never, w2.ctx as never);
    assert.deepEqual(w2.cancelled, ["goal_halted"]);
    const haltedRecord = await baseStore.get("goal-unm-fence");
    assert.equal(haltedRecord?.state, "failed");
    assert.equal(haltedRecord?.reason, "unmetered_usage");
  });

  it("authorizes resource ownership before goal lifecycle mutations across shared stores", async () => {
    const sharedStore = createMemoryGoalStore();
    const aliceHost = createLocalGoalsHost({
      store: sharedStore,
      ownerUserId: "alice",
      ownerHandle: "alice",
    });
    const bobHost = createLocalGoalsHost({
      store: sharedStore,
      ownerUserId: "bob",
      ownerHandle: "bob",
    });

    await aliceHost.runOperation(
      "goal.create",
      { goal: "Alice goal", budgetUsd: 5, startKey: "goal-alice-owned" },
      { sessionId: "alice-sess" } as never,
    );

    await assert.rejects(
      () =>
        bobHost.runOperation("goal.stop", { slug: "goal-alice-owned" }, {
          sessionId: "bob-sess",
        } as never),
      (error: unknown) =>
        error instanceof Error &&
        (error as { status?: number; code?: string }).status === 403 &&
        (error as { code?: string }).code === "goal_forbidden",
    );
    await assert.rejects(
      () =>
        bobHost.runOperation("goal.complete", { slug: "goal-alice-owned" }, {
          sessionId: "bob-sess",
        } as never),
      (error: unknown) =>
        error instanceof Error &&
        (error as { status?: number; code?: string }).status === 403 &&
        (error as { code?: string }).code === "goal_forbidden",
    );
    await assert.rejects(
      () =>
        bobHost.runOperation("goal.budget.update", { slug: "goal-alice-owned", budgetUsd: 99 }, {
          sessionId: "bob-sess",
        } as never),
      (error: unknown) =>
        error instanceof Error &&
        (error as { status?: number; code?: string }).status === 403 &&
        (error as { code?: string }).code === "goal_forbidden",
    );
    await assert.rejects(
      () =>
        bobHost.runOperation(
          "goal.create",
          { goal: "Hijack", budgetUsd: 5, startKey: "goal-alice-owned" },
          { sessionId: "bob-sess" } as never,
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { status?: number; code?: string }).status === 403 &&
        (error as { code?: string }).code === "goal_forbidden",
    );

    const untouched = await sharedStore.get("goal-alice-owned");
    assert.equal(untouched?.state, "running");
    assert.equal(untouched?.budgetUsdMicros, 5_000_000);

    await aliceHost.runOperation("goal.budget.update", { slug: "goal-alice-owned", budgetUsd: 8 }, {
      sessionId: "alice-sess",
    } as never);
    await aliceHost.runOperation("goal.stop", { slug: "goal-alice-owned" }, {
      sessionId: "alice-sess",
    } as never);
    const stopped = await sharedStore.get("goal-alice-owned");
    assert.equal(stopped?.state, "canceled");
    assert.equal(stopped?.budgetUsdMicros, 8_000_000);
  });

  it("charges unregistered child subagent spend once via parent binding and retires child on halt", async () => {
    const store = createMemoryGoalStore();
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);
    const onUsage = hook.events["usage.recorded"]!;
    const onModel = hook.events["model.requested"]!;

    await host.runOperation(
      "goal.create",
      { goal: "Unregistered subagent", budgetUsd: 1, startKey: "goal-unreg-sub" },
      { sessionId: "creator-root" } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { runId: "sub-run-1" },
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        parentSessionId: "creator-root",
        session: { id: "creator-root::sub::call-1", parent: { sessionId: "creator-root" } },
        occurrence: { idempotencyKey: "occ-unreg-child-1" },
        cancel() {},
      } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { callId: "call-1" },
          childSessionId: "creator-root::sub::call-1",
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        session: { id: "creator-root" },
        occurrence: { idempotencyKey: "occ-parent-rollup-1" },
        cancel() {},
      } as never,
    );
    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "delegated-late",
          childSessionId: "creator-root::sub::call-1",
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.6 },
        },
      } as never,
      {
        session: { id: "creator-root" },
        occurrence: { idempotencyKey: "occ-parent-late-1" },
        cancel() {},
      } as never,
    );

    const afterChild = await store.get("goal-unreg-sub");
    assert.equal(afterChild?.spentUsdMicros, 600_000);
    assert.equal(afterChild?.state, "running");

    await store.halt("goal-unreg-sub", "canceled", "user_stopped");
    const subCancelled: string[] = [];
    const subEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-sub-stop" } } as never,
      {
        parentSessionId: "creator-root",
        session: { id: "creator-root::sub::call-1" },
        cancel(reason: string) {
          subCancelled.push(reason);
        },
        end(reason: string) {
          subEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(subCancelled, ["goal_halted"]);
    assert.deepEqual(subEnded, ["goal_halted"]);

    const creatorCancelled: string[] = [];
    const creatorEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-creator-release" } } as never,
      {
        session: { id: "creator-root" },
        cancel(reason: string) {
          creatorCancelled.push(reason);
        },
        end(reason: string) {
          creatorEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(creatorCancelled, []);
    assert.deepEqual(creatorEnded, []);

    const postReleaseSubCancelled: string[] = [];
    await onModel(
      { scope: { turnId: "t-post-release-sub" } } as never,
      {
        parentSessionId: "creator-root",
        session: { id: "creator-root::sub::call-2" },
        cancel(reason: string) {
          postReleaseSubCancelled.push(reason);
        },
      } as never,
    );
    assert.deepEqual(postReleaseSubCancelled, []);
  });

  it("cancels only the turn without ending the session when creator lookup fails", async () => {
    const baseStore = createMemoryGoalStore();
    let failEvents = false;
    const store: GoalStore = {
      ...baseStore,
      async listEvents(slug: string) {
        if (failEvents) throw new Error("Transient listEvents outage");
        return baseStore.listEvents(slug);
      },
    };
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);
    const onModel = hook.events["model.requested"]!;

    await host.runOperation(
      "goal.create",
      { goal: "Lookup outage", budgetUsd: 5, startKey: "goal-lookup-fail" },
      { sessionId: "creator-s" } as never,
    );
    await baseStore.halt("goal-lookup-fail", "canceled", "user_stopped");

    failEvents = true;
    const cancelled: string[] = [];
    const ended: string[] = [];
    await onModel(
      { scope: { turnId: "t-lookup-fail" } } as never,
      {
        session: { id: "creator-s" },
        cancel(reason: string) {
          cancelled.push(reason);
        },
        end(reason: string) {
          ended.push(reason);
        },
      } as never,
    );
    assert.deepEqual(cancelled, ["goal_halted"]);
    assert.deepEqual(ended, []);

    failEvents = false;
    const recoveredCancelled: string[] = [];
    const recoveredEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-lookup-ok" } } as never,
      {
        session: { id: "creator-s" },
        cancel(reason: string) {
          recoveredCancelled.push(reason);
        },
        end(reason: string) {
          recoveredEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(recoveredCancelled, []);
    assert.deepEqual(recoveredEnded, []);
  });

  it("keeps durable halt-failed marker across turn.settled and reopened SQLite host for worker, creator, and attribute-only worker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-durable-fence-"));
    try {
      const scenarios = [
        { name: "canceled-worker", mode: "worker" as const },
        { name: "creator-completed", mode: "creator" as const },
        { name: "attribute-only-worker", mode: "attr" as const },
      ];

      for (const scenario of scenarios) {
        const dbPath = join(dir, `${scenario.name}.sqlite`);
        let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
        const store1 = createFileGoalStore(dbPath, () => new Date(clockMs));
        let haltOutage = true;
        let recordOutage = scenario.mode !== "creator";
        const flakyStore: GoalStore = {
          ...store1,
          async recordUsage(input) {
            if (recordOutage) throw new Error("Simulated ledger outage");
            return store1.recordUsage(input);
          },
          async halt(slug, terminal, reason) {
            if (haltOutage) throw new Error("Simulated halt outage");
            return store1.halt(slug, terminal, reason);
          },
        };
        const host1 = createLocalGoalsHost({ store: flakyStore, now: () => new Date(clockMs) });
        const hook1 = createGoalHook(() => host1.enforcement);

        const slug = `goal-${scenario.name}`;
        await host1.runOperation(
          "goal.create",
          { goal: scenario.name, budgetUsd: 5, startKey: slug },
          { sessionId: `creator-${scenario.name}` } as never,
        );
        const sessionId =
          scenario.mode === "creator" ? `creator-${scenario.name}` : `worker-${scenario.name}`;
        if (scenario.mode === "worker") {
          await store1.registerSession(sessionId, slug);
        }

        const makeCtx = (sid: string, withAttr = false) => {
          const cancelled: string[] = [];
          const ended: string[] = [];
          const session: { id: string; auth?: { current: { attributes: { goalSlug: string } } } } =
            { id: sid };
          if (withAttr) {
            session.auth = { current: { attributes: { goalSlug: slug } } };
          }
          return {
            cancelled,
            ended,
            ctx: {
              session,
              cancel(reason: string) {
                cancelled.push(reason);
              },
              end(reason: string) {
                ended.push(reason);
              },
            },
          };
        };

        const first = makeCtx(sessionId, scenario.mode === "attr");
        await hook1.events["model.requested"]!(
          { scope: { turnId: "t-1" } } as never,
          first.ctx as never,
        );
        assert.deepEqual(first.cancelled, []);

        await hook1.events["usage.recorded"]!(
          {
            type: "usage.recorded",
            data: {
              kind: "model",
              owner: { runId: "r-1" },
              usage:
                scenario.mode === "creator"
                  ? { inputTokens: 100, outputTokens: 50 }
                  : { inputTokens: 100, outputTokens: 50, costUsd: 0.25 },
            },
          } as never,
          { ...first.ctx, occurrence: { idempotencyKey: `occ-${scenario.name}` } } as never,
        );

        await hook1.events["turn.settled"]!(
          {
            type: "turn.settled",
            data: { outcome: scenario.mode === "creator" ? "completed" : "canceled" },
          } as never,
          first.ctx as never,
        );

        clockMs += 11 * 60_000;
        haltOutage = false;
        recordOutage = false;
        const store2 = createFileGoalStore(dbPath, () => new Date(clockMs));
        const host2 = createLocalGoalsHost({ store: store2, now: () => new Date(clockMs) });
        const hook2 = createGoalHook(() => host2.enforcement);
        await store2.registerSession(`fresh-worker-${scenario.name}`, slug);

        const fresh = makeCtx(`fresh-worker-${scenario.name}`);
        await hook2.events["model.requested"]!(
          { scope: { turnId: "t-2" } } as never,
          fresh.ctx as never,
        );
        assert.deepEqual(fresh.cancelled, ["usage_accounting_failed"]);
        assert.deepEqual(fresh.ended, ["usage_accounting_failed"]);
        assert.equal((await store2.get(slug))?.state, "failed");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves cancel/end commands when settleSession fails and fails closed on enforcement read errors", async () => {
    let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
    const baseStore = createMemoryGoalStore(() => new Date(clockMs));
    let failSettle = false;
    let failRead = false;
    const store: GoalStore = {
      ...baseStore,
      async isHalted(slug: string) {
        if (failRead) throw new Error("Simulated read outage");
        return baseStore.isHalted(slug);
      },
      async settleSession(sessionId: string, outcome: string) {
        if (failSettle) throw new Error("Simulated settleSession outage");
        return baseStore.settleSession(sessionId, outcome);
      },
    };
    const host = createLocalGoalsHost({ store, now: () => new Date(clockMs) });
    const hook = createGoalHook(() => host.enforcement);
    const onModel = hook.events["model.requested"]!;

    await host.runOperation(
      "goal.create",
      { goal: "Settle resilience", budgetUsd: 1, startKey: "goal-settle-err", timeoutSec: 60 },
      { sessionId: "creator-settle" } as never,
    );
    await baseStore.registerSession("worker-settle", "goal-settle-err");

    failRead = true;
    const readErrCancelled: string[] = [];
    const readErrEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-read-err" } } as never,
      {
        session: { id: "worker-settle" },
        cancel(reason: string) {
          readErrCancelled.push(reason);
        },
        end(reason: string) {
          readErrEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(readErrCancelled, ["goal_enforcement_failed"]);
    assert.deepEqual(readErrEnded, []);
    failRead = false;

    failSettle = true;
    clockMs += 120_000;
    const deadlineCancelled: string[] = [];
    const deadlineEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-deadline" } } as never,
      {
        session: { id: "worker-settle" },
        cancel(reason: string) {
          deadlineCancelled.push(reason);
        },
        end(reason: string) {
          deadlineEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(deadlineCancelled, ["timeout"]);
    assert.deepEqual(deadlineEnded, ["timeout"]);

    const haltedCancelled: string[] = [];
    const haltedEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-halted" } } as never,
      {
        session: { id: "worker-settle" },
        cancel(reason: string) {
          haltedCancelled.push(reason);
        },
        end(reason: string) {
          haltedEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(haltedCancelled, ["goal_halted"]);
    assert.deepEqual(haltedEnded, ["goal_halted"]);
  });

  it("normalizes surrounding whitespace in startKey so stop succeeds on the returned slug", async () => {
    const store = createMemoryGoalStore();
    const host = createLocalGoalsHost({ store });
    const parsedCreate = CreateGoalInputSchema.parse({
      goal: "Trimmed slug goal",
      budgetUsd: 2,
      startKey: " sales ",
    });
    assert.equal(parsedCreate.startKey, "sales");
    const created = (await host.runOperation("goal.create", parsedCreate, {
      sessionId: "creator-trim",
    } as never)) as { slug: string };
    assert.equal(created.slug, "sales");

    const parsedStop = StopGoalOperationInputSchema.parse({ slug: created.slug });
    const stopped = (await host.runOperation("goal.stop", parsedStop, {
      sessionId: "creator-trim",
    } as never)) as { state: string };
    assert.equal(stopped.state, "canceled");
  });

  it("cancels active creator turn on budget exhaustion without ending the session and allows next human turn", async () => {
    const store = createMemoryGoalStore();
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);
    const onModel = hook.events["model.requested"]!;
    const onUsage = hook.events["usage.recorded"]!;

    await host.runOperation(
      "goal.create",
      { goal: "Creator active budget", budgetUsd: 1, startKey: "goal-creator-active" },
      { sessionId: "creator-active" } as never,
    );

    const turn1Cancelled: string[] = [];
    const turn1Ended: string[] = [];
    const turn1Ctx = {
      session: { id: "creator-active" },
      cancel(reason: string) {
        turn1Cancelled.push(reason);
      },
      end(reason: string) {
        turn1Ended.push(reason);
      },
    };
    await onModel({ scope: { turnId: "t-1" } } as never, turn1Ctx as never);
    assert.deepEqual(turn1Cancelled, []);

    await onUsage(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "r-1" }, usage: { costUsd: 1.1 } },
      } as never,
      { ...turn1Ctx, occurrence: { idempotencyKey: "occ-creator-1" } } as never,
    );
    assert.deepEqual(turn1Cancelled, ["budget_exhausted"]);
    assert.deepEqual(turn1Ended, []);
    assert.equal((await store.get("goal-creator-active"))?.state, "failed");

    const nextHumanCancelled: string[] = [];
    const nextHumanEnded: string[] = [];
    await onModel(
      { scope: { turnId: "t-2" } } as never,
      {
        session: { id: "creator-active" },
        cancel(reason: string) {
          nextHumanCancelled.push(reason);
        },
        end(reason: string) {
          nextHumanEnded.push(reason);
        },
      } as never,
    );
    assert.deepEqual(nextHumanCancelled, []);
    assert.deepEqual(nextHumanEnded, []);
  });

  it("accounts for workflow delegated spend while skipping confirmed shared-ledger child roll-ups", async () => {
    const store = createMemoryGoalStore();
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);
    const onUsage = hook.events["usage.recorded"]!;

    await host.runOperation(
      "goal.create",
      { goal: "Workflow spend", budgetUsd: 1, startKey: "goal-wf-spend" },
      { sessionId: "creator-wf" } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "child-r1" }, usage: { costUsd: 0.1 } },
      } as never,
      {
        parentSessionId: "creator-wf",
        session: { id: "creator-wf::sub::reviewer" },
        occurrence: { idempotencyKey: "occ-wf-child-1" },
        cancel() {},
      } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: {
          kind: "model",
          owner: { callId: "call_42" },
          childSessionId: "creator-wf::sub::reviewer",
          usage: { costUsd: 0.1 },
        },
      } as never,
      {
        session: { id: "creator-wf" },
        occurrence: { idempotencyKey: "occ-wf-child-rollup" },
        cancel() {},
      } as never,
    );

    const wfCancelled: string[] = [];
    await onUsage(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { callId: "workflow-call-1" }, usage: { costUsd: 0.6 } },
      } as never,
      {
        session: { id: "creator-wf" },
        occurrence: { idempotencyKey: "occ-wf-call-1" },
        cancel(reason: string) {
          wfCancelled.push(reason);
        },
      } as never,
    );

    await onUsage(
      {
        type: "usage.recorded",
        data: { kind: "delegated-late", usage: { costUsd: 0.6 } },
      } as never,
      {
        session: { id: "creator-wf" },
        occurrence: { idempotencyKey: "occ-wf-late-1" },
        cancel(reason: string) {
          wfCancelled.push(reason);
        },
      } as never,
    );

    const record = await store.get("goal-wf-spend");
    assert.equal(record?.spentUsdMicros, 1_300_000);
    assert.equal(record?.state, "failed");
    assert.equal(record?.reason, "budget_exhausted");
    assert.deepEqual(wfCancelled, ["budget_exhausted"]);
  });

  it("cancels model admission when initial pending marker write fails", async () => {
    const baseStore = createMemoryGoalStore();
    let failWrites = false;
    const store: GoalStore = {
      ...baseStore,
      async settleSession(sessionId: string, outcome: string) {
        if (failWrites) throw new Error("Simulated write outage");
        return baseStore.settleSession(sessionId, outcome);
      },
    };
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);

    await host.runOperation(
      "goal.create",
      { goal: "Admission fail closed", budgetUsd: 1, startKey: "goal-admit-fail" },
      { sessionId: "creator-admit" } as never,
    );
    await baseStore.registerSession("worker-admit", "goal-admit-fail");

    failWrites = true;
    const cancelled: string[] = [];
    const ended: string[] = [];
    await hook.events["model.requested"]!(
      { scope: { turnId: "t-admit" } } as never,
      {
        session: { id: "worker-admit" },
        cancel(reason: string) {
          cancelled.push(reason);
        },
        end(reason: string) {
          ended.push(reason);
        },
      } as never,
    );
    assert.deepEqual(cancelled, ["goal_enforcement_failed"]);
    assert.deepEqual(ended, []);
  });

  it("catches transient findSession error in usage.recorded and halts on turn.settled", async () => {
    const baseStore = createMemoryGoalStore();
    let failNextFind = false;
    const store: GoalStore = {
      ...baseStore,
      async findSession(sessionId: string) {
        if (failNextFind) {
          failNextFind = false;
          throw new Error("Transient findSession error");
        }
        return baseStore.findSession(sessionId);
      },
    };
    const host = createLocalGoalsHost({ store });
    const hook = createGoalHook(() => host.enforcement);

    await host.runOperation(
      "goal.create",
      { goal: "Usage lookup failure", budgetUsd: 1, startKey: "goal-usage-find-fail" },
      { sessionId: "creator-uf" } as never,
    );
    await baseStore.registerSession("worker-uf", "goal-usage-find-fail");

    const cancelled: string[] = [];
    const ctx = {
      session: { id: "worker-uf" },
      cancel(reason: string) {
        cancelled.push(reason);
      },
      end() {},
    };
    await hook.events["model.requested"]!({ scope: { turnId: "t-uf-1" } } as never, ctx as never);

    failNextFind = true;
    await hook.events["usage.recorded"]!(
      {
        type: "usage.recorded",
        data: { kind: "model", owner: { runId: "r-uf-1" }, usage: { costUsd: 1.1 } },
      } as never,
      { ...ctx, occurrence: { idempotencyKey: "occ-uf-1" } } as never,
    );
    assert.deepEqual(cancelled, ["usage_accounting_failed"]);

    await hook.events["turn.settled"]!(
      { type: "turn.settled", data: { outcome: "completed" } } as never,
      ctx as never,
    );
    assert.equal((await baseStore.get("goal-usage-find-fail"))?.state, "failed");
  });

  it("rebinds settled attribute-bound sessions from goal A to B without overwriting unresolved charges", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-attr-rebind-"));
    try {
      const dbPath = join(dir, "rebind.sqlite");
      let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
      const store1 = createFileGoalStore(dbPath, () => new Date(clockMs));
      let failB = false;
      const flakyStore: GoalStore = {
        ...store1,
        async recordUsage(input) {
          if (failB && input.goalSlug === "goal-b") throw new Error("Outage on B");
          return store1.recordUsage(input);
        },
        async halt(slug, terminal, reason) {
          if (failB && slug === "goal-b") throw new Error("Halt outage on B");
          return store1.halt(slug, terminal, reason);
        },
      };
      const host1 = createLocalGoalsHost({ store: flakyStore, now: () => new Date(clockMs) });
      const hook1 = createGoalHook(() => host1.enforcement);

      await host1.runOperation(
        "goal.create",
        { goal: "Goal A", budgetUsd: 5, startKey: "goal-a" },
        { sessionId: "creator-a" } as never,
      );
      await host1.runOperation(
        "goal.create",
        { goal: "Goal B", budgetUsd: 5, startKey: "goal-b" },
        { sessionId: "creator-b" } as never,
      );

      const mkAttrCtx = (slug: string, sid = "attr-worker") => {
        const cancelled: string[] = [];
        return {
          cancelled,
          ctx: {
            session: { id: sid, auth: { current: { attributes: { goalSlug: slug } } } },
            cancel(reason: string) {
              cancelled.push(reason);
            },
            end() {},
          },
        };
      };

      const onA = mkAttrCtx("goal-a");
      await hook1.events["model.requested"]!(
        { scope: { turnId: "t-a1" } } as never,
        onA.ctx as never,
      );
      await hook1.events["usage.recorded"]!(
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "r-a1" }, usage: { costUsd: 0.1 } },
        } as never,
        { ...onA.ctx, occurrence: { idempotencyKey: "occ-a1" } } as never,
      );
      await hook1.events["turn.settled"]!(
        { type: "turn.settled", data: { outcome: "completed" } } as never,
        onA.ctx as never,
      );

      failB = true;
      const onB = mkAttrCtx("goal-b");
      await hook1.events["model.requested"]!(
        { scope: { turnId: "t-b1" } } as never,
        onB.ctx as never,
      );
      assert.equal((await store1.findSession("attr-worker"))?.goalSlug, "goal-b");

      await hook1.events["usage.recorded"]!(
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "r-b1" }, usage: { costUsd: 0.2 } },
        } as never,
        { ...onB.ctx, occurrence: { idempotencyKey: "occ-b1" } } as never,
      );
      await hook1.events["turn.settled"]!(
        { type: "turn.settled", data: { outcome: "canceled" } } as never,
        onB.ctx as never,
      );

      const moveBackWhileUnresolved = mkAttrCtx("goal-a");
      await hook1.events["model.requested"]!(
        { scope: { turnId: "t-a2" } } as never,
        moveBackWhileUnresolved.ctx as never,
      );
      assert.deepEqual(moveBackWhileUnresolved.cancelled, ["usage_accounting_failed"]);
      assert.equal((await store1.findSession("attr-worker"))?.goalSlug, "goal-b");

      clockMs += 11 * 60_000;
      failB = false;
      const store2 = createFileGoalStore(dbPath, () => new Date(clockMs));
      const host2 = createLocalGoalsHost({ store: store2, now: () => new Date(clockMs) });
      const hook2 = createGoalHook(() => host2.enforcement);
      await store2.registerSession("fresh-a", "goal-a");
      await store2.registerSession("fresh-b", "goal-b");

      const freshA = mkAttrCtx("goal-a", "fresh-a");
      await hook2.events["model.requested"]!(
        { scope: { turnId: "t-fa" } } as never,
        freshA.ctx as never,
      );
      assert.deepEqual(freshA.cancelled, []);
      assert.equal((await store2.get("goal-a"))?.state, "running");

      const freshB = mkAttrCtx("goal-b", "fresh-b");
      await hook2.events["model.requested"]!(
        { scope: { turnId: "t-fb" } } as never,
        freshB.ctx as never,
      );
      assert.deepEqual(freshB.cancelled, ["usage_accounting_failed"]);
      assert.equal((await store2.get("goal-b"))?.state, "failed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checks unresolved goal A ownership before already-stopped goal B early exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-unresolved-before-b-"));
    try {
      const dbPath = join(dir, "unresolved.sqlite");
      let clockMs = Date.parse("2026-01-01T00:00:00.000Z");
      const store1 = createFileGoalStore(dbPath, () => new Date(clockMs));
      let failA = true;
      const flakyStore: GoalStore = {
        ...store1,
        async recordUsage(input) {
          if (failA && input.goalSlug === "goal-a") throw new Error("Outage on A");
          return store1.recordUsage(input);
        },
        async halt(slug, terminal, reason) {
          if (failA && slug === "goal-a") throw new Error("Halt outage on A");
          return store1.halt(slug, terminal, reason);
        },
      };
      const host1 = createLocalGoalsHost({ store: flakyStore, now: () => new Date(clockMs) });
      const hook1 = createGoalHook(() => host1.enforcement);

      await host1.runOperation(
        "goal.create",
        { goal: "Goal A", budgetUsd: 5, startKey: "goal-a" },
        { sessionId: "creator-a" } as never,
      );
      await host1.runOperation(
        "goal.create",
        { goal: "Goal B", budgetUsd: 5, startKey: "goal-b" },
        { sessionId: "creator-b" } as never,
      );
      await store1.halt("goal-b", "canceled", "user_stopped");

      const mkCtx = (slug: string, sid: string) => {
        const cancelled: string[] = [];
        return {
          cancelled,
          ctx: {
            session: { id: sid, auth: { current: { attributes: { goalSlug: slug } } } },
            cancel(reason: string) {
              cancelled.push(reason);
            },
            end() {},
          },
        };
      };

      const onA = mkCtx("goal-a", "worker-move");
      await hook1.events["model.requested"]!(
        { scope: { turnId: "t-a1" } } as never,
        onA.ctx as never,
      );
      await hook1.events["usage.recorded"]!(
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "r-a1" }, usage: { costUsd: 0.2 } },
        } as never,
        { ...onA.ctx, occurrence: { idempotencyKey: "occ-a1" } } as never,
      );

      failA = false;
      const store2 = createFileGoalStore(dbPath, () => new Date(clockMs));
      const host2 = createLocalGoalsHost({ store: store2, now: () => new Date(clockMs) });
      const hook2 = createGoalHook(() => host2.enforcement);

      const movedToStoppedB = mkCtx("goal-b", "worker-move");
      await hook2.events["model.requested"]!(
        { scope: { turnId: "t-b1" } } as never,
        movedToStoppedB.ctx as never,
      );
      assert.deepEqual(movedToStoppedB.cancelled, ["usage_accounting_failed"]);
      assert.equal((await store2.get("goal-a"))?.state, "failed");

      clockMs += 11 * 60_000;
      await store2.registerSession("fresh-a", "goal-a");
      const freshA = mkCtx("goal-a", "fresh-a");
      await hook2.events["model.requested"]!(
        { scope: { turnId: "t-fa" } } as never,
        freshA.ctx as never,
      );
      assert.deepEqual(freshA.cancelled, ["goal_halted"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats goal_state_conflict on already-terminal goal as settled so creator turns are not blocked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-goals-terminal-conflict-"));
    try {
      const dbPath = join(dir, "terminal.sqlite");
      const store = createFileGoalStore(dbPath);
      const host = createLocalGoalsHost({ store });
      const hook = createGoalHook(() => host.enforcement);

      await host.runOperation(
        "goal.create",
        { goal: "Late unmetered after stop", budgetUsd: 5, startKey: "goal-late-unm" },
        { sessionId: "creator-late" } as never,
      );
      await store.registerSession("worker-late", "goal-late-unm");

      const workerCancelled: string[] = [];
      const workerCtx = {
        session: { id: "worker-late" },
        cancel(reason: string) {
          workerCancelled.push(reason);
        },
        end() {},
      };
      await hook.events["model.requested"]!(
        { scope: { turnId: "t-w1" } } as never,
        workerCtx as never,
      );

      await host.runOperation("goal.stop", { slug: "goal-late-unm" }, {
        sessionId: "other-stopper",
      } as never);

      await hook.events["usage.recorded"]!(
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "r-late-1" },
            usage: { inputTokens: 100, outputTokens: 20 },
          },
        } as never,
        { ...workerCtx, occurrence: { idempotencyKey: "occ-late-unm" } } as never,
      );
      await hook.events["turn.settled"]!(
        { type: "turn.settled", data: { outcome: "canceled" } } as never,
        workerCtx as never,
      );

      for (const turnId of ["t-c1", "t-c2"]) {
        const creatorCancelled: string[] = [];
        const creatorEnded: string[] = [];
        await hook.events["model.requested"]!(
          { scope: { turnId } } as never,
          {
            session: { id: "creator-late" },
            cancel(reason: string) {
              creatorCancelled.push(reason);
            },
            end(reason: string) {
              creatorEnded.push(reason);
            },
          } as never,
        );
        assert.deepEqual(creatorCancelled, []);
        assert.deepEqual(creatorEnded, []);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
