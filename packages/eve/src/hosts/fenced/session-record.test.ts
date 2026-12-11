import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { Validator } from "#compiled/@cfworker/json-schema/index.js";
import { z } from "#compiled/zod/index.js";

type JsonSchemaDoc = ConstructorParameters<typeof Validator>[0];

import { contextStorage } from "#context/container.js";
import { UploadPolicyKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createBuiltinDurableDriver } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import {
  fromPendingDelivery,
  joinSessionContext,
  parseSessionRecord,
  splitSessionContext,
  toPendingDelivery,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { defineTool } from "#tools/definition.js";

const SCHEMA_PATH = resolve(import.meta.dirname, "storage-v1.schema.json");
const storageSchema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as {
  readonly $defs: Record<string, JsonSchemaDoc>;
};

function makeValidator(defName: keyof typeof storageSchema.$defs) {
  return new Validator(
    {
      $defs: storageSchema.$defs,
      $ref: `#/$defs/${String(defName)}`,
    } as JsonSchemaDoc,
    "2020-12",
  );
}

describe("SessionRecord v1 schema & context split", () => {
  const alice = {
    attributes: { role: "admin" },
    authenticator: "web",
    principalId: "alice",
    principalType: "user" as const,
  };
  const bob = {
    attributes: {},
    authenticator: "web",
    principalId: "bob",
    principalType: "user" as const,
  };

  it("splits serialized context into auth, reactions, harnessState, and userState while stripping process-local keys", () => {
    const split = splitSessionContext({
      "eve.auth": bob,
      "eve.bundle": { processLocal: true },
      "eve.harness.stackShape": { shape: "v1" },
      "eve.initiatorAuth": alice,
      "eve.reactions": {
        continuation: {
          delivery: {
            idempotencyKey: "s1:continue:turn_0",
            payloads: [{ message: "Follow up" }],
          },
          turnId: "turn_0",
        },
        latest: { "turn.settled": 3 },
        slots: { "memory:default": { digest: "d1", since: 1, value: "ok" } },
      },
      "eve.sessionAgent": { reference: { id: "agent-1", kind: "runtime" } },
      "eve.stateLayout": 1,
      "eve.steeredBy": [bob],
      "eve.uploadPolicy": "disabled",
      "eve:mount.custom": { mounted: true },
      userCounter: 42,
    });

    expect(split.auth).toEqual({
      current: bob,
      initiator: alice,
      steeredBy: [bob],
    });
    expect(split.reactions).toEqual({
      continuation: {
        delivery: {
          idempotencyKey: "s1:continue:turn_0",
          payloads: [{ message: "Follow up" }],
        },
        turnId: "turn_0",
      },
    });
    expect(split.harnessState).toEqual({
      "eve.harness.stackShape": { shape: "v1" },
      "eve.reactions": {
        latest: { "turn.settled": 3 },
        slots: { "memory:default": { digest: "d1", since: 1, value: "ok" } },
      },
      "eve:mount.custom": { mounted: true },
    });
    expect(split.userState).toEqual({ userCounter: 42 });

    const rejoined = joinSessionContext(split)!;
    expect(rejoined["eve.auth"]).toEqual(bob);
    expect(rejoined["eve.initiatorAuth"]).toEqual(alice);
    expect(rejoined["eve.steeredBy"]).toEqual([bob]);
    expect(rejoined["eve.harness.stackShape"]).toEqual({ shape: "v1" });
    expect(rejoined["eve:mount.custom"]).toEqual({ mounted: true });
    expect(rejoined.userCounter).toBe(42);
    expect(rejoined["eve.reactions"]).toEqual({
      continuation: split.reactions!.continuation,
      latest: { "turn.settled": 3 },
      slots: { "memory:default": { digest: "d1", since: 1, value: "ok" } },
    });
    expect(rejoined["eve.sessionAgent"]).toBeUndefined();
    expect(rejoined["eve.bundle"]).toBeUndefined();
    expect(rejoined["eve.stateLayout"]).toBeUndefined();
    expect(rejoined["eve.uploadPolicy"]).toBeUndefined();

    const anonSplit = splitSessionContext({
      "eve.auth": null,
      "eve.initiatorAuth": null,
    });
    expect(anonSplit.auth).toEqual({ current: null, initiator: null });
    expect(joinSessionContext(anonSplit)).toEqual({
      "eve.auth": null,
      "eve.initiatorAuth": null,
    });
  });

  it("preserves serializable uploadPolicy, inputText, and clientContext on PendingDelivery without carrier keys", () => {
    const rawInput = attachClientContext(
      attachInputText(
        {
          auth: alice,
          deliveries: [{ deliveryId: "del-1", parts: [{ kind: "text" as const, text: "hi" }] }],
          message: "hi",
          principalPolicy: "match" as const,
          turnPolicy: "steer" as const,
          uploadPolicy: { allowedMediaTypes: ["image/png"], maxBytes: 1024 },
        },
        "approve",
      ),
      ["ephemeral-ctx"],
    );
    const pending = toPendingDelivery(rawInput);

    expect(pending).toEqual({
      auth: alice,
      clientContext: ["ephemeral-ctx"],
      deliveries: [{ deliveryId: "del-1", parts: [{ kind: "text", text: "hi" }] }],
      deliveryId: "del-1",
      inputText: "approve",
      message: "hi",
      principalPolicy: "match",
      turnPolicy: "steer",
      uploadPolicy: { allowedMediaTypes: ["image/png"], maxBytes: 1024 },
    });
    expect("__eveInputText" in pending).toBe(false);
    expect("__eveClientContext" in pending).toBe(false);
    expect(makeValidator("PendingDeliveryV1").validate(pending).valid).toBe(true);

    const restored = fromPendingDelivery(pending)!;
    expect(readInputText(restored)).toBe("approve");
    expect(readClientContext(restored)).toEqual(["ephemeral-ctx"]);
    expect(restored.uploadPolicy).toEqual({ allowedMediaTypes: ["image/png"], maxBytes: 1024 });
  });

  it("rejects pre-release v1 records that still carry serializedContext", () => {
    expect(() =>
      parseSessionRecord(
        JSON.stringify({
          compaction: {},
          continuationToken: "actor:legacy",
          fence: 1,
          historyChunkIds: [],
          pendingInputs: [],
          schemaVersion: 1,
          serializedContext: { "eve.auth": alice },
          sessionId: "legacy",
          updatedAt: 1,
        }),
      ),
    ).toThrow(/legacy serializedContext/);
  });

  it("enforces durable PendingDelivery uploadPolicy when a different replica drains a queued delivery", async () => {
    const storage = createMemoryStorage();
    const observedPoliciesOnReplicaB: unknown[] = [];

    const makeReplica = (
      responses: Parameters<typeof createScriptedModel>[0],
      recordPolicy: boolean,
    ) => {
      const scripted = createScriptedModel(responses);
      const core = createCoreAgent({
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        name: "cross-replica-upload-policy",
        tools: {
          gate_op: defineTool({
            approval: () => "user-approval",
            description: "Parks the turn on approval.",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
          inspect_policy: defineTool({
            description: "Reads UploadPolicyKey from the active step context.",
            execute: async () => {
              const policy = contextStorage.getStore()?.get(UploadPolicyKey);
              if (recordPolicy) observedPoliciesOnReplicaB.push(policy);
              return JSON.stringify(policy ?? null);
            },
            inputSchema: z.object({}),
          }),
        },
      });
      return createFencedActorRuntime({
        agent: core.agent,
        resolveModel: core.resolveModel,
        storage,
        tools: core.tools,
      });
    };

    const replicaA = makeReplica(
      [{ toolCall: { id: "c-gate", input: {}, name: "gate_op" } }, "Approved turn 1."],
      false,
    );
    const parked = await replicaA.deliver("sess-cross-policy", {
      auth: alice,
      message: "Start turn 1",
    });
    expect(parked.status).toBe("parked");

    const queued = await replicaA.deliver("sess-cross-policy", {
      auth: bob,
      message: "Bob queued delivery with restrictive upload policy",
      turnPolicy: "queue",
      uploadPolicy: { allowedMediaTypes: ["text/plain"], maxBytes: 4 },
    });
    expect(queued.queuedOnly).toBe(true);

    const storedDuringQueue = (await replicaA.getRecord("sess-cross-policy"))!;
    expect(storedDuringQueue.pendingInputs[0]?.uploadPolicy).toEqual({
      allowedMediaTypes: ["text/plain"],
      maxBytes: 4,
    });
    expect(makeValidator("SessionRecordV1").validate(storedDuringQueue).valid).toBe(true);

    const replicaB = makeReplica(
      [
        "Approved on B.",
        { toolCall: { id: "c-inspect", input: {}, name: "inspect_policy" } },
        "Processed Bob on B.",
      ],
      true,
    );
    const resumed = await replicaB.deliver("sess-cross-policy", {
      answers: [
        {
          deliveryId: "ans-b-1",
          interactionId: parked.openInteractionIds[0]!,
          optionId: "approve",
          responder: alice,
          responseId: "resp-b-1",
        },
      ],
      auth: alice,
      deliveries: [{ deliveryId: "ans-b-1", parts: [] }],
    });
    expect(resumed.settledTurn?.output).toBe("Approved on B.");
    await replicaB.wake("sess-cross-policy");
    let afterBob = (await replicaB.getRecord("sess-cross-policy"))!;
    for (
      let i = 0;
      i < 40 && (afterBob.pendingInputs.length > 0 || afterBob.ownerId !== undefined);
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
      afterBob = (await replicaB.getRecord("sess-cross-policy"))!;
    }
    expect(afterBob.pendingInputs).toEqual([]);
    expect(observedPoliciesOnReplicaB).toEqual([
      { allowedMediaTypes: ["text/plain"], maxBytes: 4 },
    ]);
    expect(afterBob.harnessState?.["eve.uploadPolicy"]).toBeUndefined();
  });

  it("preserves uploadPolicy through turn.queued across a parked keep-on-steer durable sleep wake", async () => {
    const storage = createMemoryStorage();
    const lines = createStoredLineStore(storage);
    let clock = 10_000;
    const durableSleep = createDurableSleepTool();
    const observedPolicies: unknown[] = [];

    const makeActor = (responses: Parameters<typeof createScriptedModel>[0]) => {
      const core = createCoreAgent({
        model: createScriptedModel(responses).model,
        modelContextWindowTokens: 128_000,
        name: "queued-upload-policy-agent",
        tools: {
          durable_sleep: durableSleep.tool,
          inspect_policy: defineTool({
            description: "Reads UploadPolicyKey from the active step context.",
            execute: async () => {
              observedPolicies.push(contextStorage.getStore()?.get(UploadPolicyKey));
              return "inspected";
            },
            inputSchema: z.object({}),
          }),
        },
      });
      return createFencedActorRuntime({
        agent: core.agent,
        continuations: [
          createBuiltinDurableDriver({ durable_sleep: durableSleep.body }, { now: () => clock }),
        ],
        lines,
        now: () => clock,
        resolveModel: core.resolveModel,
        storage,
        tools: core.tools,
      });
    };

    const replicaA = makeActor([
      { toolCall: { id: "c-sleep", input: { ms: 5_000 }, name: "durable_sleep" } },
      "Turn 1 complete",
    ]);
    await replicaA.deliver("sess-queued-upload-policy", { message: "Start turn 1" });

    await replicaA.deliver("sess-queued-upload-policy", {
      message: "Queued turn 2",
      turnPolicy: "queue",
      uploadPolicy: "disabled",
    });

    clock += 10_000;
    const replicaB = makeActor([
      "Turn 1 resumed",
      { toolCall: { id: "c-inspect", input: {}, name: "inspect_policy" } },
      "Turn 2 done",
    ]);
    const woke = await replicaB.wake("sess-queued-upload-policy");
    expect(woke?.status).toBe("idle");
    expect(observedPolicies).toEqual(["disabled"]);
  });

  it("validates a multi-turn golden session across all 4 storage key spaces against storage-v1.schema.json", async () => {
    const storage = createMemoryStorage();
    const lines = createStoredLineStore(storage);
    let clock = 10_000;
    const counter = defineState<number>("golden-counter", () => 0);

    const durableSleep = createDurableSleepTool();
    const makeActor = (responses: Parameters<typeof createScriptedModel>[0]) => {
      const core = createCoreAgent({
        model: createScriptedModel(responses).model,
        modelContextWindowTokens: 128_000,
        name: "golden-v1-agent",
        tools: {
          approve_action: defineTool({
            approval: () => "user-approval",
            description: "Requires user approval and bumps state.",
            execute: async () => {
              const next = counter.update((n) => n + 1);
              return `approved:${next}`;
            },
            inputSchema: z.object({}),
          }),
          sleep: durableSleep.tool,
        },
      });
      return createFencedActorRuntime({
        agent: core.agent,
        continuations: [
          createBuiltinDurableDriver({ sleep: durableSleep.body }, { now: () => clock }),
        ],
        lines,
        now: () => clock,
        resolveModel: core.resolveModel,
        storage,
        tools: core.tools,
      });
    };

    const actor1 = makeActor([
      { toolCall: { id: "c-approve", input: {}, name: "approve_action" } },
      { toolCall: { id: "c-sleep", input: { ms: 5_000 }, name: "sleep" } },
    ]);

    const parkedApproval = await actor1.deliver("sess-golden", {
      auth: alice,
      message: "Run approval then sleep",
      uploadPolicy: "disabled",
    });
    expect(parkedApproval.status).toBe("parked");
    const approvalId = parkedApproval.openInteractionIds[0]!;

    const parkedSleep = await actor1.deliver("sess-golden", {
      answers: [
        {
          deliveryId: "ans-del-1",
          interactionId: approvalId,
          optionId: "approve",
          responder: alice,
          responseId: "resp-1",
        },
      ],
      auth: alice,
      deliveries: [{ deliveryId: "ans-del-1", parts: [] }],
    });
    expect(parkedSleep.status).toBe("parked");
    expect(parkedSleep.wakeAt).toBe(15_000);

    const sessionValidator = makeValidator("SessionRecordV1");
    const chunkValidator = makeValidator("HistoryChunkV1");
    const lineValidator = makeValidator("CommittedLineV1");
    const alarmValidator = makeValidator("AlarmIndexEntryV1");

    const allKeys = await storage.list("");
    const sessionKeys = allKeys.filter((k) => k.startsWith("session:"));
    const chunkKeys = allKeys.filter((k) => k.startsWith("chunk:"));
    const lineKeys = allKeys.filter((k) => k.startsWith("lines:") && k.includes("/c/"));
    const alarmKeys = allKeys.filter((k) => k.startsWith("alarm:") && !k.endsWith("__indexed__"));

    expect(sessionKeys).toEqual(["session:sess-golden"]);
    expect(chunkKeys.length).toBeGreaterThanOrEqual(1);
    expect(lineKeys.length).toBeGreaterThanOrEqual(1);
    expect(alarmKeys.length).toBeGreaterThanOrEqual(1);

    const rawSession = (await storage.get("session:sess-golden"))!.value;
    expect(rawSession).not.toContain("serializedContext");
    expect(rawSession).not.toContain("eve.sessionAgent");
    expect(rawSession).not.toContain("eve.bundle");
    expect(rawSession).not.toContain("eve.stateLayout");
    expect(rawSession).not.toContain("eve.uploadPolicy");

    const parsedSession = JSON.parse(rawSession) as SessionRecord;
    const sessionCheck = sessionValidator.validate(parsedSession);
    expect(sessionCheck.errors).toEqual([]);
    expect(sessionCheck.valid).toBe(true);
    expect(parsedSession.auth?.current).toEqual(alice);
    expect(parsedSession.activeUploadPolicy).toBe("disabled");
    expect(parsedSession.harnessState?.["eve.uploadPolicy"]).toBeUndefined();
    expect(parsedSession.userState?.["golden-counter"]).toBe(1);

    for (const key of chunkKeys) {
      const value = JSON.parse((await storage.get(key))!.value);
      const res = chunkValidator.validate(value);
      expect(res.errors).toEqual([]);
      expect(res.valid).toBe(true);
    }

    for (const key of lineKeys) {
      const encoded = (await storage.get(key))!.value;
      const value = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      const res = lineValidator.validate(value);
      expect(res.errors).toEqual([]);
      expect(res.valid).toBe(true);
    }

    for (const key of alarmKeys) {
      const value = JSON.parse((await storage.get(key))!.value);
      const res = alarmValidator.validate(value);
      expect(res.errors).toEqual([]);
      expect(res.valid).toBe(true);
    }

    clock = 15_500;
    const actor2 = makeActor(["Woke up cleanly with counter preserved."]);
    const resumed = await actor2.wake("sess-golden");
    expect(resumed?.settledTurn?.output).toBe("Woke up cleanly with counter preserved.");
    const finalRecord = (await actor2.getRecord("sess-golden"))!;
    expect(finalRecord.userState?.["golden-counter"]).toBe(1);
    expect(finalRecord.activeUploadPolicy).toBeUndefined();
    expect(sessionValidator.validate(finalRecord).valid).toBe(true);
  });

  it("enforces activeUploadPolicy across a consumed delivery slice boundary and clears it on settlement", async () => {
    const storage = createMemoryStorage();
    let clock = 1_000;
    const seenUploadPolicies: unknown[] = [];
    const durableSleep = createDurableSleepTool();
    const makeActor = (
      responses: Parameters<typeof createScriptedModel>[0],
      checkPolicy?: () => void,
    ) => {
      const queue = Array.isArray(responses) ? [...responses] : undefined;
      const core = createCoreAgent({
        model: createScriptedModel((call, index) => {
          checkPolicy?.();
          return queue !== undefined
            ? queue.shift()!
            : (responses as (c: typeof call, i: number) => never)(call, index);
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          sleep: durableSleep.tool,
        },
      });
      return createFencedActorRuntime({
        agent: core.agent,
        continuations: [
          createBuiltinDurableDriver({ sleep: durableSleep.body }, { now: () => clock }),
        ],
        now: () => clock,
        resolveModel: core.resolveModel,
        storage,
        tools: core.tools,
      });
    };

    const actor1 = makeActor([
      { toolCall: { id: "c-nap-up", input: { ms: 5_000 }, name: "sleep" } },
    ]);
    const parked = await actor1.deliver("sess-active-upload", {
      auth: alice,
      deliveries: [{ deliveryId: "d-up-1", parts: [] }],
      message: "Nap then wait",
      uploadPolicy: "disabled",
    });
    expect(parked.status).toBe("parked");
    const whileParked = (await actor1.getRecord("sess-active-upload"))!;
    expect(whileParked.pendingInputs).toEqual([]);
    expect(whileParked.activeUploadPolicy).toBe("disabled");

    clock = 7_000;
    const { UploadPolicyKey } = await import("#context/keys.js");
    const { contextStorage } = await import("#context/container.js");
    const actor2 = makeActor(["Awake with policy."], () => {
      seenUploadPolicies.push(contextStorage.getStore()?.get(UploadPolicyKey));
    });
    const woke = await actor2.wake("sess-active-upload");
    expect(woke?.settledTurn?.output).toBe("Awake with policy.");
    expect(seenUploadPolicies).toEqual(["disabled"]);
    const settled = (await actor2.getRecord("sess-active-upload"))!;
    expect(settled.activeUploadPolicy).toBeUndefined();
  });
});
