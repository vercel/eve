import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime, type FencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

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

describe("FencedActor code upgrade", () => {
  it("serves an incoming delivery immediately on the current revision and releases the lease for the newer revision", async () => {
    const storage = createMemoryStorage();
    let rev1Calls = 0;
    let rev2Calls = 0;

    let pauseTurn1!: () => void;
    const turn1Paused = new Promise<void>((resolve) => {
      pauseTurn1 = resolve;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });

    const agent1 = createCoreAgent({
      instructions: "Rev 1 assistant.",
      model: createScriptedModel(async () => {
        rev1Calls += 1;
        if (rev1Calls === 1) {
          pauseTurn1();
          await turn1Gate;
        }
        return `reply-from-rev1-${rev1Calls}`;
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-upgrade-agent",
    });
    const agent2 = createCoreAgent({
      instructions: "Rev 2 assistant.",
      model: createScriptedModel(() => {
        rev2Calls += 1;
        return `reply-from-rev2-${rev2Calls}`;
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-upgrade-agent",
    });

    const handovers: string[] = [];
    const actor1 = createFencedActorRuntime({
      ...agent1,
      codeRevision: "rev-1",
      onHandover: (sessionId) => {
        handovers.push(sessionId);
      },
      ownerId: "worker-rev-1",
      storage,
    });
    const actor2 = createFencedActorRuntime({
      ...agent2,
      codeRevision: "rev-2",
      ownerId: "worker-rev-2",
      storage,
    });

    const turn1Promise = actor1.deliver("sess-upgrade-1", { message: "turn 1" });
    await turn1Paused;

    const queuedFromRev2 = await actor2.deliver("sess-upgrade-1", {
      message: "turn 2 via rev-2 ingress",
    });
    expect(queuedFromRev2.status).toBe("running");

    const queuedFollowUp = await actor2.deliver("sess-upgrade-1", {
      message: "turn 3 queued behind rev-2",
    });
    expect(queuedFollowUp.status).toBe("running");

    releaseTurn1();
    const turn1Result = await turn1Promise;
    expect(turn1Result.settledTurn?.output).toBe("reply-from-rev1-1");

    const released = await waitForRecord(
      actor2,
      "sess-upgrade-1",
      (record) => record.ownerId === undefined,
    );
    expect(readCodeUpgradeState(released.state)?.lastUpgradedAt).toBeTypeOf("number");
    expect(rev1Calls).toBe(2);
    expect(released.pendingInputs.length).toBe(1);

    const onRev2 = await actor2.deliver("sess-upgrade-1", { message: "turn 4 on rev-2" });
    expect(onRev2.status).toBe("idle");
    expect(rev2Calls).toBeGreaterThanOrEqual(1);
    expect(onRev2.settledTurn?.output).toContain("reply-from-rev2-");
  });

  it("does not upgrade while waiting on a HITL approval and upgrades once approved", async () => {
    const storage = createMemoryStorage();
    let call = 0;

    let pauseSetup!: () => void;
    const setupPaused = new Promise<void>((resolve) => {
      pauseSetup = resolve;
    });
    let releaseSetup!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });

    const guardedTool = defineTool({
      approval: () => "user-approval",
      description: "Needs approval.",
      execute: async () => ({ ok: true }),
      inputSchema: z.object({}),
    });

    const agent1 = createCoreAgent({
      instructions: "Approval assistant.",
      model: createScriptedModel(async () => {
        call += 1;
        if (call === 1) {
          pauseSetup();
          await setupGate;
          return "setup-done";
        }
        if (call === 2) {
          return { toolCall: { id: "tc-approve", input: {}, name: "guarded" } };
        }
        return `settled-${call}`;
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-hitl-upgrade",
      tools: { guarded: guardedTool },
    });
    const agent2 = createCoreAgent({
      instructions: "Approval assistant.",
      model: createScriptedModel(() => {
        call += 1;
        return `settled-rev2-${call}`;
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-hitl-upgrade",
      tools: { guarded: guardedTool },
    });

    const actor1 = createFencedActorRuntime({
      ...agent1,
      capabilities: { requestInput: true },
      codeRevision: "rev-1",
      ownerId: "worker-1",
      storage,
    });
    const actor2 = createFencedActorRuntime({
      ...agent2,
      capabilities: { requestInput: true },
      codeRevision: "rev-2",
      ownerId: "worker-2",
      storage,
    });

    const setupPromise = actor1.deliver("sess-hitl", { message: "setup" });
    await setupPaused;
    await actor2.deliver("sess-hitl", { message: "run guarded" });
    releaseSetup();
    await setupPromise;

    const parkedRecord = await waitForRecord(
      actor1,
      "sess-hitl",
      (record) => record.ownerId === undefined,
    );
    expect(readCodeUpgradeState(parkedRecord.state)?.observedRevision).toBe("rev-2");
    expect(readCodeUpgradeState(parkedRecord.state)?.lastUpgradedAt).toBeUndefined();

    const interactionId = Object.keys(storedProjection(parkedRecord.state).view.interactions)[0];
    expect(interactionId).toBeDefined();

    const approved = await actor2.deliver("sess-hitl", {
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
    const afterApproval = await actor2.getRecord("sess-hitl");
    expect(readCodeUpgradeState(afterApproval?.state)?.observedRevision).toBeUndefined();
  });

  it("disables code upgrade with harness: false and isolates throwing codeUpgrade layers", async () => {
    const storage = createMemoryStorage();
    const disabledAgent = createCoreAgent({
      harness: false,
      instructions: "No default harness.",
      model: createScriptedModel(() => "ok-disabled").model,
      modelContextWindowTokens: 128_000,
      name: "fenced-disabled",
    });
    let pauseDisabled!: () => void;
    const disabledPaused = new Promise<void>((resolve) => {
      pauseDisabled = resolve;
    });
    let releaseDisabled!: () => void;
    const disabledGate = new Promise<void>((resolve) => {
      releaseDisabled = resolve;
    });
    let disabledCalls = 0;
    const slowDisabled = createCoreAgent({
      harness: false,
      instructions: "No default harness.",
      model: createScriptedModel(async () => {
        disabledCalls += 1;
        if (disabledCalls === 1) {
          pauseDisabled();
          await disabledGate;
        }
        return "ok-disabled";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-disabled",
    });

    const actorDisabled1 = createFencedActorRuntime({
      ...slowDisabled,
      codeRevision: "rev-1",
      ownerId: "worker-disabled-1",
      storage,
    });
    const actorDisabled2 = createFencedActorRuntime({
      ...disabledAgent,
      codeRevision: "rev-2",
      ownerId: "worker-disabled-2",
      storage,
    });

    const d1 = actorDisabled1.deliver("sess-disabled", { message: "hi" });
    await disabledPaused;
    await actorDisabled2.deliver("sess-disabled", { message: "next" });
    releaseDisabled();
    await d1;
    const disabledRec = await waitForRecord(
      actorDisabled1,
      "sess-disabled",
      (record) => record.ownerId === undefined,
    );
    expect(readCodeUpgradeState(disabledRec.state)?.lastUpgradedAt).toBeUndefined();

    let pauseThrow!: () => void;
    const throwPaused = new Promise<void>((resolve) => {
      pauseThrow = resolve;
    });
    let releaseThrow!: () => void;
    const throwGate = new Promise<void>((resolve) => {
      releaseThrow = resolve;
    });
    let throwCalls = 0;
    const throwingAgent = createCoreAgent({
      harness: defineHarness({
        codeUpgrade() {
          throw new Error("boom in codeUpgrade");
        },
      }),
      instructions: "Throwing upgrade layer.",
      model: createScriptedModel(async () => {
        throwCalls += 1;
        if (throwCalls === 1) {
          pauseThrow();
          await throwGate;
        }
        return "ok-survived";
      }).model,
      modelContextWindowTokens: 128_000,
      name: "fenced-throwing",
    });
    const actorThrowing1 = createFencedActorRuntime({
      ...throwingAgent,
      codeRevision: "rev-1",
      ownerId: "worker-throwing-1",
      storage,
    });
    const actorThrowing2 = createFencedActorRuntime({
      ...throwingAgent,
      codeRevision: "rev-2",
      ownerId: "worker-throwing-2",
      storage,
    });
    const th = actorThrowing1.deliver("sess-throwing", { message: "turn 1" });
    await throwPaused;
    await actorThrowing2.deliver("sess-throwing", { message: "trigger throwing stage" });
    releaseThrow();
    const thRes = await th;
    expect(thRes.settledTurn?.output).toBe("ok-survived");
    const throwingRec = await waitForRecord(
      actorThrowing1,
      "sess-throwing",
      (record) => record.ownerId === undefined,
    );
    expect(readCodeUpgradeState(throwingRec.state)?.lastUpgradedAt).toBeUndefined();
  });
});
