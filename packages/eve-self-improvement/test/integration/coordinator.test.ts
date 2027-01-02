import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { emptySessionView, foldEvents, type ReceivedEvent } from "eve/events";
import { config, experiment } from "./fixtures.js";
import type { Active, Experiment } from "../../extension/lib/types.js";

let active: Active;
let progress = { turnId: "", calls: [] as { name: string; state: string; output?: string }[] };
mock.module("eve/context", {
  exports: {
    defineState: () => ({
      get: () => progress,
      update: (update: (value: typeof progress) => typeof progress) => {
        progress = update(progress);
      },
    }),
  },
});
mock.module("../../extension/extension.js", { exports: { default: { config: config() } } });
mock.module("../../extension/lib/store.js", {
  exports: {
    storageBackend: () => "blob",
    store: () => ({
      async active() {
        return structuredClone(active);
      },
      async renew() {},
      async bindSession() {
        return structuredClone(active.experiment);
      },
      async save(_lease: unknown, value: Experiment | null) {
        active.experiment = structuredClone(value);
      },
    }),
  },
});
const step = (await import("../../extension/subagents/coordinator/tools/step.js")).default;
const authorize = (await import("../../extension/subagents/coordinator/hooks/authorize.js"))
  .default;
function context(
  entries: { outcome?: string; output?: unknown; turn?: string; name?: string }[],
  auth: { authenticator: string; principalId: string; principalType: string } = {
    authenticator: "basic",
    principalId: "owner",
    principalType: "user",
  },
) {
  const facts: { type: string; data: unknown }[] = [{ type: "session.started", data: {} }];
  for (const [i, entry] of entries.entries()) {
    const turnId = entry.turn ?? "current";
    facts.push(
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId: `delivery-${i}` }, follows: null },
      },
      {
        type: "call.requested",
        data: {
          callId: `call-${i}`,
          owner: { turnId },
          capability: { kind: "agent", name: entry.name ?? "analyst" },
        },
      },
      { type: "call.started", data: { callId: `call-${i}` } },
    );
    if (entry.outcome)
      facts.push({
        type: "call.settled",
        data: { callId: `call-${i}`, outcome: entry.outcome, output: entry.output },
      });
  }
  const ctx = {
    view: foldEvents(
      emptySessionView(),
      facts.map((fact, line) => ({
        ...fact,
        meta: { position: { line, index: 0 }, at: "2026-11-20T00:00:00Z", endOfLine: true },
      })) as ReceivedEvent[],
    ),
    session: {
      id: "coordinator",
      turn: { id: "current" },
      auth: { current: auth },
      parent: { sessionId: "root-fixture", rootSessionId: "root-fixture" },
    },
  };
  authorize.events!["call.settled"]!({} as never, ctx as never);
  return ctx as never;
}
function reset() {
  active = {
    lease: { owner: "owner", fence: 1, until: Date.now() + 60_000 },
    experiment: { ...experiment(), status: "review", reviewDigest: "current-review" },
  };
}
test("coordinator uses the analyst's committed result rather than a substituted decision", async () => {
  reset();
  const result = await step.execute!(
    {
      action: "review",
      result: JSON.stringify({ action: "accept", reason: "Coordinator substitution" }),
    } as never,
    context([
      {
        outcome: "completed",
        output: JSON.stringify({ action: "wait", reason: "Await human clarification" }),
      },
    ]),
  );
  assert.equal(active.experiment!.reviewedDigest, undefined);
  assert.equal(active.experiment!.reason, "Await human clarification");
  assert.equal((result as { action: string }).action, "done");
});
test("coordinator rejects missing, stale-turn, failed or unavailable analyst results", async () => {
  for (const entries of [
    [],
    [{ outcome: "completed", output: "{}", turn: "previous" }],
    [{ outcome: "failed" }],
    [{ outcome: "completed" }],
    [{ outcome: "completed", output: "x".repeat(16001) }],
    [{ outcome: "rejected" }],
    [{ outcome: "interrupted" }],
    [{ outcome: "completed", output: "{}", name: "maintainer" }],
    [{ outcome: "completed", output: "{}" }, { outcome: "failed" }],
  ]) {
    reset();
    await assert.rejects(async () => {
      await step.execute!(
        {
          action: "review",
          result: JSON.stringify({ action: "accept", reason: "No committed decision" }),
        } as never,
        context(entries),
      );
    }, /completed analyst.*result/);
    assert.equal(active.experiment!.reviewedDigest, undefined);
  }
});

test("coordinator preserves the pending stage while the analyst is still running", async () => {
  reset();
  const result = await step.execute!({ action: "review" }, context([{}]));
  assert.equal((result as { action: string }).action, "pending");
  assert.equal(active.experiment!.reviewedDigest, undefined);
});

test("coordinator authorizes delegated sessions started by the configured owner and rejects strangers", async () => {
  reset();
  const ownerCtx = context([{}], {
    authenticator: "basic",
    principalId: "owner",
    principalType: "user",
  });
  const ownerResult = await step.execute!({ action: "review" }, ownerCtx);
  assert.equal((ownerResult as { action: string }).action, "pending");

  const strangerCtx = context([{}], {
    authenticator: "basic",
    principalId: "stranger",
    principalType: "user",
  });
  await assert.rejects(
    async () => step.execute!({ action: "next" }, strangerCtx),
    /No active authorized self-improvement delegation/,
  );
});

test("resuming a delegated task keeps recovery commitments in the controller", async () => {
  reset();
  const e = active.experiment!;
  const check = {
    name: "independent recovery replay",
    status: "failed" as const,
    reason: "1 disallowed change",
  };
  e.checks = [check];
  e.recoveryRounds = [
    { base: e.base, head: "b".repeat(40), seal: "c".repeat(64), count: 20, check },
  ];
  for (const status of ["coding", "analyzing"] as const) {
    e.status = status;
    const result = (await step.execute!({ action: "next" }, context([]))) as {
      action: string;
      payload: string;
    };
    const payload = JSON.parse(result.payload);
    const delegated = status === "coding" ? payload : payload.experiment;
    assert.deepEqual(delegated.checks, [check]);
    assert.equal(delegated.recoveryRounds, undefined);
    assert.ok(!result.payload.includes(e.recoveryRounds[0]!.seal));
  }
});

test("only the active analyst can locate files at the experiment base before coding", async (t) => {
  reset();
  const e = active.experiment!;
  e.coordinatorSession = "coordinator";
  const find = (
    await import("../../extension/subagents/coordinator/subagents/analyst/tools/find_paths.js")
  ).default;
  const { GitHub } = await import("../../extension/lib/providers.js");
  const calls: string[] = [];
  t.mock.method(GitHub.prototype, "api", async (path: string) => {
    calls.push(path);
    const paths = ["agent/tools/lookup.ts", ".github/workflows/lookup.yml", "test/other.ts"];
    return {
      tree: [
        ...paths.map((path) => ({ path, type: "blob", mode: "100644" })),
        { path: "lookup-link", type: "blob", mode: "120000" },
        ...Array.from({ length: 31 }, (_, i) => ({
          path: `src/many-${i}.ts`,
          type: "blob",
          mode: "100644",
        })),
      ],
    };
  });
  const lookup = async (query: string, parent = "coordinator") =>
    find.execute!({ query }, {
      session: {
        id: "analyst",
        auth: { current: { authenticator: "basic", principalId: "owner", principalType: "user" } },
        parent: { sessionId: parent, rootSessionId: e.rootSession },
      },
    } as never);
  await assert.rejects(lookup("lookup"), /active analysis/);
  e.status = "analyzing";
  await assert.rejects(lookup("lookup", "other"), /authorized analyst/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await lookup("LOOKUP"), {
    matches: [
      { path: "agent/tools/lookup.ts", allowed: true },
      { path: ".github/workflows/lookup.yml", allowed: false },
    ],
    truncated: false,
  });
  assert.deepEqual(calls, [`/repos/fixture/agent/git/trees/${e.base}?recursive=1`]);
  const result = await lookup("many-");
  assert.ok("matches" in result);
  assert.equal(result.truncated, true);
  assert.equal(result.matches.length, 30);
});
