import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { contextStorage } from "#context/container.js";
import { UploadPolicyKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { createCoreAgent } from "#embed/core-agent.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import {
  collectSliceAbortSignal,
  NO_CANCEL,
  planActorSlice,
  projectActorCheckpoint,
} from "#hosts/fenced/actor-shared.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import {
  assertChannelBindingMatch,
  canAdmitDuringActiveTurn,
  chunkStorageKey,
  createInitialSessionRecord,
  deleteHistoryChunks,
  fromPendingDelivery,
  HISTORY_CHUNK_SIZE,
  hydrateHarnessSession,
  joinSessionContext,
  loadHistoryChunks,
  parseSessionRecord,
  projectChannelBinding,
  saveHistoryChunks,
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
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";
import type { JsonObject } from "#shared/json.js";

const SCHEMA_PATH = resolve(import.meta.dirname, "storage-v1.schema.json");
const storageSchema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as {
  readonly $defs: Record<string, JsonObject>;
};

function makeValidator(defName: keyof typeof storageSchema.$defs) {
  const validate = createJsonSchemaValidator(
    {
      $defs: storageSchema.$defs,
      $ref: `#/$defs/${String(defName)}`,
    },
    undefined,
    { applyDefaults: false, failClosed: true },
  );
  return {
    validate(value: unknown) {
      const result = validate(value);
      return { errors: result.issues ?? [], valid: result.issues === undefined };
    },
  };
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
          preserveAuthAttributes: ["action_token"],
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
      preserveAuthAttributes: ["action_token"],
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
    expect(restored.preserveAuthAttributes).toEqual(["action_token"]);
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
        ...core,
        storage,
      });
    };

    const replicaA = makeReplica(
      [{ toolCall: { id: "c-gate", input: {}, name: "gate_op" } }, "Approved turn 1."],
      false,
    );
    const parked = await replicaA.deliver("sess-cross-policy", {
      auth: alice,
      message: "Start turn 1",
      uploadPolicy: { allowedMediaTypes: ["image/*", "text/plain"], maxBytes: 1024 },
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
        { toolCall: { id: "c-inspect-alice", input: {}, name: "inspect_policy" } },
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
      uploadPolicy: { allowedMediaTypes: ["image/png"], maxBytes: 8192 },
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
      { allowedMediaTypes: ["image/png"], maxBytes: 1024 },
      { allowedMediaTypes: ["text/plain"], maxBytes: 4 },
    ]);
    expect(afterBob.harnessState?.["eve.uploadPolicy"]).toBeUndefined();
    expect(afterBob.activeUploadPolicy).toBeUndefined();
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
        ...core,
        continuations: [
          createResumableToolDriver({ durable_sleep: durableSleep.spec }, { now: () => clock }),
        ],
        lines,
        now: () => clock,
        resolveModel: core.resolveModel,
        storage,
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
        ...core,
        continuations: [
          createResumableToolDriver({ sleep: durableSleep.spec }, { now: () => clock }),
        ],
        lines,
        now: () => clock,
        resolveModel: core.resolveModel,
        storage,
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

  it("rejects mismatched channel bindings at admission and preserves current binding on race", () => {
    const bound = {
      channel: {
        auth: null,
        channelKey: "a",
        dispatchedSeq: 0,
        state: {},
      },
      pendingInputs: [],
    };
    expect(() => assertChannelBindingMatch(bound, { channelKey: "b" })).toThrow(
      "Channel binding mismatch.",
    );
    expect(() => assertChannelBindingMatch(bound, { channelKey: "a" })).not.toThrow();

    const projected = projectChannelBinding(
      bound.channel,
      {
        channelMeta: { channelKey: "b" },
        deliveryId: "d-b",
        message: [{ text: "hi", type: "text" }],
      },
      [],
    );
    expect(projected).toBe(bound.channel);
  });

  it("initializes a brand-new channel binding's dispatchedSeq from the opening turn's firstSeq", () => {
    const taken = {
      channelMeta: { channelKey: "ch" },
      deliveryId: "d-1",
      message: [{ text: "hi", type: "text" as const }],
    };
    const facts = [
      { data: { cause: { deliveryId: "d-1" }, turnId: "turn_1" }, type: "turn.started" },
    ] as never;

    const projected = projectChannelBinding(undefined, taken, facts, 5);
    expect(projected).toMatchObject({
      channelKey: "ch",
      dispatchedSeq: 4,
      turnId: "turn_1",
    });
    expect(projectChannelBinding(undefined, taken, facts, 0)?.dispatchedSeq).toBe(-1);
    expect(projectChannelBinding(undefined, taken, facts)?.dispatchedSeq).toBe(-1);
  });

  it("preserves turnPolicy queue on mixed continuationWakes and message inputs while still admitting pure wakes", () => {
    const state = createInitialSessionRecord("sess-wake-queue", 1_000).state;
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "human" as const,
    };

    expect(
      canAdmitDuringActiveTurn(
        state,
        { continuationWakes: [{ callId: "c1", hookToken: "tok-1" }] },
        alice,
      ),
    ).toBe(true);

    expect(
      canAdmitDuringActiveTurn(
        state,
        {
          auth: alice,
          continuationWakes: [{ callId: "c1", hookToken: "tok-1" }],
          message: "Wait until turn finishes",
          turnPolicy: "queue",
        },
        alice,
      ),
    ).toBe(false);
  });

  it("caches immutable history chunks per storage instance and evicts on delete", async () => {
    const inner = createMemoryStorage();
    let getCalls = 0;
    const storage = {
      ...inner,
      get: async (key: string) => {
        getCalls += 1;
        return inner.get(key);
      },
    };
    const prefix = Array.from({ length: HISTORY_CHUNK_SIZE }, (_, i) => ({
      content: `msg-${i}`,
      kind: "user" as const,
      role: "user" as const,
    }));
    const extra = [{ content: "msg-extra", role: "assistant" as const }];

    const ids1 = await saveHistoryChunks(storage, "s-cache", prefix);
    expect(ids1).toHaveLength(1);

    const { history: loaded1 } = await hydrateHarnessSession(storage, {
      ...createInitialSessionRecord("s-cache", 0),
      historyChunkIds: ids1,
    });
    expect(loaded1).toEqual(prefix);
    expect(getCalls).toBe(1);

    const loaded2 = await loadHistoryChunks(storage, ids1);
    expect(loaded2).toEqual(prefix);
    expect(getCalls).toBe(1);

    const ids2 = await saveHistoryChunks(storage, "s-cache", [...loaded1, ...extra], ids1);
    expect(ids2[0]).toBe(ids1[0]);
    expect(ids2).toHaveLength(2);

    const mutated = [
      { content: "mutated", kind: "user" as const, role: "user" as const },
      ...loaded1.slice(1),
    ];
    const ids3 = await saveHistoryChunks(storage, "s-cache", mutated, ids1);
    expect(ids3[0]).not.toBe(ids1[0]);

    let otherGets = 0;
    const otherStorage = {
      ...inner,
      get: async (key: string) => {
        otherGets += 1;
        return inner.get(key);
      },
    };
    const coldLoaded = await loadHistoryChunks(otherStorage, ids1);
    expect(coldLoaded).toEqual(prefix);
    expect(otherGets).toBe(1);

    await deleteHistoryChunks(storage, ids1);
    await expect(loadHistoryChunks(storage, ids1)).rejects.toThrow(/Missing history chunk/);
  });

  it("isolates mutable history reads from the cached history used for hydration", async () => {
    const storage = createMemoryStorage();
    const content = [{ text: "committed", type: "text" as const }];
    const ids = await saveHistoryChunks(storage, "s-mutable", [
      { content, kind: "user", role: "user" },
    ]);
    const [message] = await loadHistoryChunks(storage, ids);
    if (message?.role !== "user" || !Array.isArray(message.content)) {
      throw new Error("Expected a user message with content parts.");
    }
    message.content.push({ text: "extra", type: "text" });
    const part = message.content[0];
    if (part?.type !== "text") throw new Error("Expected a text part.");
    part.text = "rewritten";
    const changedIds = await saveHistoryChunks(storage, "s-mutable", [message], ids);
    expect(changedIds[0]).not.toBe(ids[0]);

    const { history } = await hydrateHarnessSession(storage, {
      ...createInitialSessionRecord("s-mutable", 0),
      historyChunkIds: ids,
    });
    const [committed] = history;
    if (committed?.role !== "user" || !Array.isArray(committed.content)) {
      throw new Error("Expected committed user message parts.");
    }
    expect(() => Object.assign(committed, { content: "rewritten" })).toThrow(TypeError);
    expect(() => Object.assign(committed.content[0]!, { text: "rewritten" })).toThrow(TypeError);
    expect(await loadHistoryChunks(storage, ids)).toEqual([
      { content, kind: "user", role: "user" },
    ]);
  });

  it("loads history with mutable URL objects without sharing them across reads", async () => {
    const storage = createMemoryStorage();
    const ids = await saveHistoryChunks(storage, "s-url", [
      {
        content: [
          { data: new URL("https://example.com/original"), mediaType: "text/plain", type: "file" },
        ],
        kind: "user",
        role: "user",
      },
    ]);
    const readUrl = async () => {
      const [message] = await loadHistoryChunks(storage, ids);
      const part = message?.role === "user" ? message.content[0] : undefined;
      if (typeof part !== "object" || part.type !== "file" || !(part.data instanceof URL)) {
        throw new Error("Expected a file with URL data.");
      }
      return part.data;
    };
    (await readUrl()).pathname = "/rewritten";
    expect((await readUrl()).href).toBe("https://example.com/original");
  });

  it("loads deeply nested JSON tool results on cold and warm history reads and hydration", async () => {
    const storage = createMemoryStorage();
    const depth = 2_500;
    let value: JsonObject = { leaf: "result" };
    for (let i = 0; i < depth; i += 1) value = { child: value };
    const historyChunkIds = await saveHistoryChunks(storage, "s-deep", [
      {
        content: [
          {
            output: { type: "json", value },
            toolCallId: "call",
            toolName: "read",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ]);
    const record = { ...createInitialSessionRecord("s-deep", 0), historyChunkIds };
    const get = vi.spyOn(storage, "get");
    const readLeaf = ([message]: readonly HarnessModelMessage[]) => {
      const part = message?.role === "tool" ? message.content[0] : undefined;
      if (part?.type !== "tool-result" || part.output.type !== "json") {
        throw new Error("Expected a JSON tool result.");
      }
      let node = part.output.value as JsonObject;
      for (let i = 0; i < depth; i += 1) node = node.child as JsonObject;
      return node;
    };

    const cold = await loadHistoryChunks(storage, historyChunkIds);
    expect(readLeaf(cold)).toEqual({ leaf: "result" });
    Object.assign(readLeaf(cold), { leaf: "edited" });
    const warm = await loadHistoryChunks(storage, historyChunkIds);
    expect(readLeaf(warm)).toEqual({ leaf: "result" });
    const { history } = await hydrateHarnessSession(storage, record);
    expect(readLeaf(history)).toEqual({ leaf: "result" });
    expect(Object.isFrozen(readLeaf(history))).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);

    const coldHydrated = await hydrateHarnessSession({ ...storage }, record);
    expect(readLeaf(coldHydrated.history)).toEqual({ leaf: "result" });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("shares a UTF-8 byte budget across stores without sharing chunks with the same ID", async () => {
    const chunkId = "same-chunk-id";
    const ids = [chunkId];
    const suffix = "界".repeat(1024 * 1024);
    const makeStore = async (label: string) => {
      const storage = createMemoryStorage();
      const get = vi.spyOn(storage, "get");
      const content = label + suffix;
      await storage.cas(
        chunkStorageKey(chunkId),
        null,
        JSON.stringify([{ content, role: "user" }]),
      );
      return { content, get, storage };
    };
    const [a, b, c] = await Promise.all([makeStore("a"), makeStore("b"), makeStore("c")]);
    const read = async ({ content, storage }: typeof a) => {
      expect((await loadHistoryChunks(storage, ids))[0]?.content).toBe(content);
    };
    await read(a);
    await read(b);
    await read(a);
    await read(c);
    await read(a);
    await read(c);
    expect(a.get).toHaveBeenCalledTimes(1);
    expect(c.get).toHaveBeenCalledTimes(1);
    await read(b);
    expect(b.get).toHaveBeenCalledTimes(2);

    await deleteHistoryChunks(b.storage, ids);
    await expect(loadHistoryChunks(b.storage, ids)).rejects.toThrow(/Missing history chunk/);
    await read(c);
    expect(c.get).toHaveBeenCalledTimes(1);
  });

  it("leaves existing entries cached when a single history chunk exceeds the byte budget", async () => {
    const storage = createMemoryStorage();
    const get = vi.spyOn(storage, "get");
    const small = await saveHistoryChunks(storage, "s-small", [
      { content: "small", kind: "user", role: "user" },
    ]);
    const content = "界".repeat(3 * 1024 * 1024);
    const large = await saveHistoryChunks(storage, "s-large", [
      { content, kind: "user", role: "user" },
    ]);
    await loadHistoryChunks(storage, small);
    expect((await loadHistoryChunks(storage, large))[0]?.content).toBe(content);
    expect((await loadHistoryChunks(storage, large))[0]?.content).toBe(content);
    expect(get).toHaveBeenCalledTimes(3);
    await loadHistoryChunks(storage, small);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("records every coalesced delivery ID in deliveredIds so retried follow-ups deduplicate", () => {
    const initial = createInitialSessionRecord("sess-coalesce-dedup", 1_000);
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const first = toPendingDelivery({
      auth: alice,
      deliveries: [{ deliveryId: "del-a1", parts: [{ kind: "text", text: "first" }] }],
      message: "first",
    });
    const second = toPendingDelivery({
      auth: alice,
      deliveries: [{ deliveryId: "del-a2", parts: [{ kind: "text", text: "second" }] }],
      message: "second",
    });
    const latest: SessionRecord = {
      ...initial,
      pendingInputs: [first, second],
    };
    const coalesced = toPendingDelivery({
      auth: alice,
      deliveries: [
        { deliveryId: "del-a1", parts: [{ kind: "text", text: "first" }] },
        { deliveryId: "del-a2", parts: [{ kind: "text", text: "second" }] },
      ],
      message: "first\n\nsecond",
    });
    const next = projectActorCheckpoint(latest, {
      hasControls: false,
      historyChunkIds: [],
      leaseMs: 30_000,
      now: 2_000,
      ownerId: "owner-1",
      runnable: false,
      snapshot: {
        serializedContext: {},
        session: {
          compaction: initial.compaction!,
          continuationToken: "",
          history: [],
          sessionId: initial.sessionId,
          state: initial.state,
        },
      },
      taken: coalesced,
    });
    expect(next.pendingInputs).toEqual([]);
    expect(next.deliveredIds).toEqual(["del-a1", "del-a2"]);
  });

  it("coalesces startup deliveries only when auth matches, preserving preserveAuthAttributes, clientContext, and abort signals", () => {
    const initial = createInitialSessionRecord("sess-batch-auth", 1_000);
    const aliceBase = {
      attributes: { action_token: "tok-secret", tenant: "t1" },
      authenticator: "slack",
      issuer: "slack",
      principalId: "alice",
      principalType: "user" as const,
      subject: "sub-alice-1",
    };
    const aliceOmittedToken = {
      attributes: { tenant: "t1" },
      authenticator: "slack",
      issuer: "slack",
      principalId: "alice",
      principalType: "user" as const,
      subject: "sub-alice-1",
    };
    const aliceOtherTenant = {
      attributes: { tenant: "t2" },
      authenticator: "slack",
      issuer: "slack",
      principalId: "alice",
      principalType: "user" as const,
      subject: "sub-alice-1",
    };
    const d1 = {
      ...toPendingDelivery({
        auth: aliceBase,
        deliveries: [{ deliveryId: "d1", parts: [{ kind: "text", text: "one" }] }],
        message: "one",
        preserveAuthAttributes: ["action_token"],
      }),
      clientContext: ["ctx-1"],
    };
    const d2 = {
      ...toPendingDelivery({
        auth: aliceOmittedToken,
        deliveries: [{ deliveryId: "d2", parts: [{ kind: "text", text: "two" }] }],
        message: "two",
        preserveAuthAttributes: ["action_token"],
      }),
      clientContext: ["ctx-2"],
    };
    const d3 = toPendingDelivery({
      auth: aliceOtherTenant,
      deliveries: [{ deliveryId: "d3", parts: [{ kind: "text", text: "three" }] }],
      message: "three",
    });
    const record: SessionRecord = { ...initial, pendingInputs: [d1, d2, d3] };
    const secondAbort = new AbortController();
    const session = {
      compaction: initial.compaction!,
      continuationToken: "",
      history: [],
      sessionId: initial.sessionId,
      state: initial.state,
    };
    const driveState = {
      knownInputs: new Set<string | undefined>(),
      local: {
        cancelling: NO_CANCEL,
        controls: [],
        steering: new AbortController(),
        waiters: new Map([
          ["d1", new Set([{ resolve: () => {}, signal: new AbortController().signal }])],
          ["d2", new Set([{ resolve: () => {}, signal: secondAbort.signal }])],
        ]),
      },
      record,
      taken: undefined as ReturnType<typeof toPendingDelivery> | undefined,
      takenIds: new Set<string>(),
      turnOf: new Map<string, string>(),
    };
    const plan = planActorSlice(driveState as never, session, 10);
    expect(plan.takenIds).toEqual(["d1", "d2"]);
    expect(plan.preSteered).toBe(true);
    expect(driveState.taken?.auth?.attributes).toEqual({
      action_token: "tok-secret",
      tenant: "t1",
    });
    expect(driveState.taken?.clientContext).toEqual(["ctx-1", "ctx-2"]);
    const signal = collectSliceAbortSignal(driveState as never, plan, new AbortController().signal);
    expect(signal.aborted).toBe(false);
    secondAbort.abort(new Error("cancel second"));
    expect(signal.aborted).toBe(true);
  });
});
