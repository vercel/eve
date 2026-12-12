import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { contextStorage } from "#context/container.js";
import { CapabilitiesKey, type SessionAuthContext } from "#context/keys.js";
import { createAgent } from "#embed/create-agent.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  createInitialSessionRecord,
  sessionStorageKey,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createLocalRuntime, type LocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const runtimes: LocalRuntime[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) {
    await rt.dispose();
  }
});

const testAdapter = {
  kind: "http",
};

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const bob: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

describe("createLocalRuntime security and durability regressions", () => {
  it("preserves RunInput.capabilities.requestInput: false in session context", async () => {
    let seenCapabilities: { readonly requestInput?: boolean } | undefined;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel([
          { toolCall: { id: "ask-1", input: {}, name: "inspectCaps" } },
          "Done.",
        ]).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "caps-agent",
      tools: {
        inspectCaps: defineTool({
          description: "Inspects session capabilities.",
          execute: async () => {
            seenCapabilities = contextStorage.getStore()?.get(CapabilitiesKey);
            return "checked";
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const rt = createLocalRuntime({ agent });
    runtimes.push(rt);
    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      capabilities: { requestInput: false },
      input: { message: "go" },
    });
    await rt.idle();
    expect(handle.sessionId).toBeTruthy();
    expect(seenCapabilities).toEqual({ requestInput: false });
  });

  it("serializes concurrent createSession calls for the same continuationToken into one session", async () => {
    const base = createMemoryStorage();
    let contCasCalls = 0;
    const delayedStorage: SessionStorage = {
      ...base,
      async cas(key, expectedVersion, value) {
        if (key.startsWith("cont:")) {
          contCasCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, contCasCalls === 1 ? 15 : 5));
        }
        return await base.cas(key, expectedVersion, value);
      },
    };
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(createScriptedModel(["First.", "Second."]).model),
      modelContextWindowTokens: 128_000,
      name: "cont-race-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage: delayedStorage });
    runtimes.push(rt);

    const [a, b] = await Promise.all([
      rt.createSession({
        adapter: testAdapter,
        auth: alice,
        continuationToken: "shared-thread-1",
        input: { message: "hello A" },
      }),
      rt.createSession({
        adapter: testAdapter,
        auth: alice,
        continuationToken: "shared-thread-1",
        input: { message: "hello B" },
      }),
    ]);
    await rt.idle();
    expect(a.sessionId).toBe(b.sessionId);
    expect([a.claimedContinuation === false, b.claimedContinuation === false].sort()).toEqual([
      false,
      true,
    ]);
  });

  it("bounds dispose() with disposeGraceMs when a turn is mid-stream", async () => {
    const entered = Promise.withResolvers<void>();
    let aborted = false;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          entered.resolve();
          await new Promise<void>((resolve) => {
            if (abortSignal?.aborted) {
              aborted = true;
              resolve();
              return;
            }
            abortSignal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return "aborted";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "dispose-grace-agent",
    });
    const rt = createLocalRuntime({ agent }, { disposeGraceMs: 40 });
    runtimes.push(rt);
    await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "hang" },
    });
    await entered.promise;
    await rt.dispose();
    runtimes.pop();
    expect(aborted).toBe(true);
  });

  it("reclaims a dead-PID local lease immediately and wakes queued deliveries after an active foreign lease expires", async () => {
    const storage = createMemoryStorage();
    let clock = 10_000;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(["Reclaimed dead PID.", "Woken after foreign lease."]).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "lease-recovery-agent",
    });

    const deadRecord: SessionRecord = {
      ...createInitialSessionRecord("sess-dead-pid", clock),
      fence: 2,
      leaseExpiresAt: clock + 30_000,
      ownerId: "local:99999999:dead-uuid",
      updatedAt: clock,
    };
    await storage.cas(sessionStorageKey("sess-dead-pid"), null, JSON.stringify(deadRecord));

    const foreignRecord: SessionRecord = {
      ...createInitialSessionRecord("sess-foreign-live", clock),
      fence: 2,
      leaseExpiresAt: clock + 50,
      ownerId: "external-owner:live",
      updatedAt: clock,
    };
    await storage.cas(sessionStorageKey("sess-foreign-live"), null, JSON.stringify(foreignRecord));

    const rt = createLocalRuntime({ agent }, { now: () => clock, storage });
    runtimes.push(rt);

    await rt.dispatchSession({
      command: { auth: alice, kind: "send", payload: { message: "resume dead" } },
      sessionId: "sess-dead-pid",
    });
    await rt.idle();
    const deadAfter = JSON.parse(
      (await storage.get(sessionStorageKey("sess-dead-pid")))!.value,
    ) as SessionRecord;
    expect(deadAfter.pendingInputs).toHaveLength(0);
    expect(deadAfter.fence).toBeGreaterThan(2);

    await rt.dispatchSession({
      command: { auth: alice, kind: "send", payload: { message: "resume foreign" } },
      sessionId: "sess-foreign-live",
    });
    clock += 100;
    await expect
      .poll(async () => {
        const current = JSON.parse(
          (await storage.get(sessionStorageKey("sess-foreign-live")))!.value,
        ) as SessionRecord;
        return current.pendingInputs.length;
      })
      .toBe(0);
    await rt.idle();
  });

  it("ignores stale or null turnId cancel without cancelling active work", async () => {
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          entered.resolve(abortSignal);
          await release.promise;
          return "Completed active turn.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "stale-cancel-agent",
    });
    const rt = createLocalRuntime({ agent });
    runtimes.push(rt);
    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "start" },
    });
    const signal = await entered.promise;

    const cancelNull = rt.dispatchSession({
      command: {
        deliveryId: "cancel-null",
        kind: "cancel",
        turnId: null,
      },
      sessionId: handle.sessionId,
    });
    const cancelStale = rt.dispatchSession({
      command: {
        deliveryId: "cancel-stale",
        kind: "cancel",
        turnId: "stale-turn-id",
      },
      sessionId: handle.sessionId,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(signal?.aborted).toBe(false);

    release.resolve();
    await Promise.all([cancelNull, cancelStale]);
    await rt.idle();
  });

  it("does not cancel another participant's waiting turn when a different principal sends with default match policy", async () => {
    const storage = createMemoryStorage();
    const entered = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const agent = await createAgent({
      instructions: "Test",
      model: markMockModel(
        createScriptedModel(async ({ abortSignal }) => {
          calls += 1;
          if (calls === 1) {
            entered.resolve(abortSignal);
            await release.promise;
            return "Alice turn complete.";
          }
          return "Bob turn complete.";
        }).model,
      ),
      modelContextWindowTokens: 128_000,
      name: "shared-channel-agent",
    });
    const rt = createLocalRuntime({ agent }, { storage });
    runtimes.push(rt);

    const handle = await rt.createSession({
      adapter: testAdapter,
      auth: alice,
      input: { message: "Alice starts" },
    });
    const aliceSignal = await entered.promise;

    await rt.dispatchSession({
      command: {
        auth: bob,
        kind: "send",
        payload: { message: "Bob interrupts" },
      },
      sessionId: handle.sessionId,
    });
    expect(aliceSignal?.aborted).toBe(false);

    release.resolve();
    await rt.idle();
    expect(calls).toBe(2);
  });
});
