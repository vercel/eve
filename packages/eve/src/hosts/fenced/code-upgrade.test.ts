import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime, type FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { defineHarness, type HarnessMount } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitForRecord(
  actor: FencedActorRuntime,
  sessionId: string,
  predicate: (record: NonNullable<Awaited<ReturnType<FencedActorRuntime["getRecord"]>>>) => boolean,
) {
  for (let tries = 0; tries < 500; tries += 1) {
    const record = await actor.getRecord(sessionId);
    if (record !== undefined && predicate(record)) return record;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for session "${sessionId}" record condition.`);
}

async function runCompetingRevisionPair(options: {
  readonly capabilities?: { readonly requestInput: true };
  readonly harness?: HarnessMount;
  readonly name: string;
  readonly rev1Reply: (call: number) =>
    | string
    | {
        readonly toolCall: {
          readonly id: string;
          readonly input: Record<string, unknown>;
          readonly name: string;
        };
      };
  readonly rev2Reply: (call: number) => string;
  readonly sessionId: string;
  readonly queuedMessages: readonly string[];
  readonly tools?: Parameters<typeof createCoreAgent>[0]["tools"];
}) {
  const storage = createMemoryStorage();
  const paused = createDeferred();
  const gate = createDeferred();
  const handovers: string[] = [];
  let rev1Calls = 0;
  let rev2Calls = 0;

  const agent1 = createCoreAgent({
    ...(options.harness !== undefined && { harness: options.harness }),
    instructions: `${options.name} rev-1.`,
    model: createScriptedModel(async () => {
      rev1Calls += 1;
      if (rev1Calls === 1) {
        paused.resolve();
        await gate.promise;
      }
      return await options.rev1Reply(rev1Calls);
    }).model,
    modelContextWindowTokens: 128_000,
    name: options.name,
    ...(options.tools !== undefined && { tools: options.tools }),
  });
  const agent2 = createCoreAgent({
    ...(options.harness !== undefined && { harness: options.harness }),
    instructions: `${options.name} rev-2.`,
    model: createScriptedModel(() => {
      rev2Calls += 1;
      return options.rev2Reply(rev2Calls);
    }).model,
    modelContextWindowTokens: 128_000,
    name: options.name,
    ...(options.tools !== undefined && { tools: options.tools }),
  });

  const actor1 = createFencedActorRuntime({
    ...agent1,
    ...(options.capabilities !== undefined && { capabilities: options.capabilities }),
    codeRevision: "rev-1",
    onHandover: (sessionId) => {
      handovers.push(sessionId);
    },
    ownerId: `${options.name}-worker-1`,
    storage,
  });
  const actor2 = createFencedActorRuntime({
    ...agent2,
    ...(options.capabilities !== undefined && { capabilities: options.capabilities }),
    codeRevision: "rev-2",
    ownerId: `${options.name}-worker-2`,
    storage,
  });

  const turn1Promise = actor1.deliver(options.sessionId, { message: "turn 1" });
  await paused.promise;
  const queuedStatuses: string[] = [];
  for (const message of options.queuedMessages) {
    queuedStatuses.push((await actor2.deliver(options.sessionId, { message })).status);
  }
  gate.resolve();
  const turn1 = await turn1Promise;
  const released = await waitForRecord(
    actor2,
    options.sessionId,
    (record) => record.ownerId === undefined,
  );
  return {
    actor1,
    actor2,
    handovers,
    queuedStatuses,
    released,
    get rev1Calls() {
      return rev1Calls;
    },
    get rev2Calls() {
      return rev2Calls;
    },
    turn1,
  };
}

describe("FencedActor code upgrade", () => {
  it("serves an incoming delivery immediately on the current revision, triggers handover, and lets rev-2 take over", async () => {
    const run = await runCompetingRevisionPair({
      name: "fenced-upgrade",
      queuedMessages: ["turn 2 via rev-2 ingress", "turn 3 queued behind rev-2"],
      rev1Reply: (n) => `reply-from-rev1-${n}`,
      rev2Reply: (n) => `reply-from-rev2-${n}`,
      sessionId: "sess-upgrade-1",
    });

    expect(run.queuedStatuses).toEqual(["running", "running"]);
    expect(run.turn1.settledTurn?.output).toBe("reply-from-rev1-1");
    expect(run.rev1Calls).toBe(2);
    expect(readCodeUpgradeState(run.released.state)?.lastUpgradedAt).toBeTypeOf("number");
    expect(run.released.pendingInputs.length).toBe(1);
    expect(run.handovers).toContain("sess-upgrade-1");

    const onRev2 = await run.actor2.deliver("sess-upgrade-1", { message: "turn 4 on rev-2" });
    expect(onRev2.status).toBe("idle");
    expect(run.rev2Calls).toBeGreaterThanOrEqual(1);
    expect(onRev2.settledTurn?.output).toContain("reply-from-rev2-");
  });

  it("does not upgrade while waiting on a HITL approval and completes cleanly on rev-2 once approved", async () => {
    const run = await runCompetingRevisionPair({
      capabilities: { requestInput: true },
      name: "fenced-hitl",
      queuedMessages: ["run guarded"],
      rev1Reply: (n) =>
        n === 1
          ? "setup-done"
          : n === 2
            ? { toolCall: { id: "tc-approve", input: {}, name: "guarded" } }
            : `settled-${n}`,
      rev2Reply: (n) => `settled-rev2-${n}`,
      sessionId: "sess-hitl",
      tools: {
        guarded: defineTool({
          approval: () => "user-approval",
          description: "Needs approval.",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
      },
    });

    expect(readCodeUpgradeState(run.released.state)?.observedRevision).toBe("rev-2");
    expect(readCodeUpgradeState(run.released.state)?.lastUpgradedAt).toBeUndefined();

    const interactionId = Object.keys(storedProjection(run.released.state).view.interactions)[0];
    expect(interactionId).toBeDefined();

    const approved = await run.actor2.deliver("sess-hitl", {
      answers: [
        {
          deliveryId: "d-approve",
          interactionId: interactionId!,
          optionId: "approve",
          responseId: "r-approve",
        },
      ],
      deliveries: [{ deliveryId: "d-approve", parts: [] }],
    });
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toContain("settled-rev2-");
    const afterApproval = await run.actor2.getRecord("sess-hitl");
    expect(readCodeUpgradeState(afterApproval?.state)?.observedRevision).toBeUndefined();
  });

  it("disables code upgrade with harness: false and isolates throwing codeUpgrade layers", async () => {
    const disabled = await runCompetingRevisionPair({
      harness: false,
      name: "fenced-disabled",
      queuedMessages: ["next"],
      rev1Reply: () => "ok-disabled",
      rev2Reply: () => "unused",
      sessionId: "sess-disabled",
    });
    expect(readCodeUpgradeState(disabled.released.state)?.lastUpgradedAt).toBeUndefined();

    const throwing = await runCompetingRevisionPair({
      harness: defineHarness({
        codeUpgrade() {
          throw new Error("boom in codeUpgrade");
        },
      }),
      name: "fenced-throwing",
      queuedMessages: ["trigger throwing stage"],
      rev1Reply: () => "ok-survived",
      rev2Reply: () => "unused",
      sessionId: "sess-throwing",
    });
    expect(throwing.turn1.settledTurn?.output).toBe("ok-survived");
    expect(readCodeUpgradeState(throwing.released.state)?.lastUpgradedAt).toBeUndefined();
  });
});
