// @linux-only: in-process session program code upgrade behavior is OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { createAgent } from "#embed/create-agent.js";
import { createCodeUpgradeHarness } from "#execution/core/code-upgrade-harness.js";
import { createDurableSessionState } from "#execution/durable-session-store.js";
import { registerSessionLineStore } from "#execution/hosts.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxPayload,
  type SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
} from "#execution/session/program.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { turnStepOn } from "#execution/session/turn-step.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

afterEach(() => resetTestRealm());

interface ManualHook extends InboxHook {
  push(payload: SessionInboxPayload): void;
  fail(error: unknown): void;
  close(): void;
}

function createManualTransport(ownerRunId = "run-1") {
  const hooks = new Map<string, ManualHook>();
  const disposedTokens: string[] = [];

  const transport: SessionInboxTransport<ManualHook> = {
    open(token) {
      const queue: (
        | { readonly kind: "value"; readonly value: SessionInboxPayload }
        | { readonly kind: "error"; readonly error: unknown }
        | { readonly kind: "done" }
      )[] = [];
      let waiter: (() => void) | undefined;

      const wake = () => {
        const resolve = waiter;
        waiter = undefined;
        resolve?.();
      };

      const hook: ManualHook = {
        token,
        push(payload) {
          queue.push({ kind: "value", value: payload });
          wake();
        },
        fail(error) {
          queue.push({ kind: "error", error });
          wake();
        },
        close() {
          queue.push({ kind: "done" });
          wake();
        },
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queue.length === 0) {
              await new Promise<void>((resolve) => {
                waiter = resolve;
              });
            }
            const next = queue.shift()!;
            if (next.kind === "done") return;
            if (next.kind === "error") throw next.error;
            yield next.value;
          }
        },
      };
      hooks.set(token, hook);
      return hook;
    },
    async confirm() {},
    async dispose(hook) {
      for (const [token, candidate] of hooks) {
        if (candidate === hook) {
          disposedTokens.push(token);
          candidate.close();
        }
      }
    },
    ownerRunId: () => ownerRunId,
  };

  return { disposedTokens, hooks, transport };
}

function createControllableTimers() {
  const scheduled: { readonly at: number; resolve: () => void }[] = [];
  const until = (at: number) =>
    new Promise<void>((resolve) => {
      scheduled.push({ at, resolve });
    });
  const fireNext = () => {
    const next = scheduled.shift();
    if (next === undefined) throw new Error("No timer scheduled.");
    next.resolve();
    return next.at;
  };
  return { fireNext, scheduled, until };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition.");
}

function makeSerializedContext(
  sessionId: string,
  agent: SessionAgent,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const [refKey, refValue] = writeAgentReference(agent.reference);
  return {
    "eve.auth": null,
    "eve.channel": { kind: "http", state: {} },
    "eve.sessionId": sessionId,
    "eve.stateLayout": 1,
    [refKey]: refValue,
    ...extra,
  };
}

function makeSendPayload(message: string, observedRevision?: string): SessionInboxPayload {
  return {
    delivery: createChannelDeliveryMetadata({
      channelKind: "channel:eve",
      channelName: "eve",
      ...(observedRevision !== undefined && { observedRevision }),
    }),
    kind: "send",
    payload: { message },
  };
}

function openSessionStream(sessionId: string) {
  const lines = createStoredLineStore(createMemoryStorage());
  const writable = lines.open(sessionId);
  const unregister = registerSessionLineStore(sessionId, lines);
  return { unregister, writable };
}

describe("runPreparedSession + turnStep code upgrade regressions", () => {
  it("preserves observedRevision across multi-step tool-call turns despite stale Turn 1 ChannelDeliveryKey", async () => {
    let modelCalls = 0;
    const agent = await createAgent({
      experimental: {
        harness: createCodeUpgradeHarness({ afterIdleMs: 5_000, minIntervalMs: 0 }),
      },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            modelCalls += 1;
            if (modelCalls === 1 || modelCalls === 3) {
              return toolCallStreamResult({
                input: "{}",
                toolCallId: `call-${modelCalls}`,
                toolName: "whoami",
              });
            }
            return textStreamResult(`reply-${modelCalls}`);
          },
          modelId: "multi-step-upgrade",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "multi-step-upgrade-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        whoami: defineTool({
          description: "Returns version.",
          execute: async () => ({ rev: "rev-1" }),
          inputSchema: z.object({}),
        }),
      },
    });
    const steppedAgent: SessionAgent = {
      ...agent,
      settings: { ...agent.settings, modelCallsPerStep: 1 },
    };
    const release = holdSessionAgent(steppedAgent);
    const stream = openSessionStream("sess-multistep");
    const { hooks, transport } = createManualTransport("run-1");
    const inbox = createSessionInbox(transport);
    const token = sessionCommandHookToken("sess-multistep");
    await inbox.claimSessionHook(token);
    const timers = createControllableTimers();

    const upgradedTargets: string[] = [];
    const runTurnStep = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected runtime call");
      },
      setAttributes: async () => {},
    });
    const boot: SessionBoot = {
      admittedDeliveryKeys: [],
      caller: undefined,
      history: [],
      serializedContext: makeSerializedContext("sess-multistep", agent, {
        "eve.channelDelivery": createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "rev-1",
        }),
      }),
      sessionId: "sess-multistep",
      sessionState: createDurableSessionState({
        session: {
          compaction: {},
          continuationToken: "",
          sessionId: "sess-multistep",
          state: {},
        },
      }),
      sessionWritable: stream.writable,
      start: {
        input: {
          deliveryMetadata: [
            {
              ...createChannelDeliveryMetadata({
                channelKind: "channel:eve",
                channelName: "eve",
                observedRevision: "rev-1",
              }),
              payloadIndex: 0,
            },
          ],
          kind: "deliver",
          payloads: [{ message: "turn 1" }],
        },
        kind: "turn",
      },
    };

    const host: SessionHost = {
      applyRunMessages: async () => {
        throw new Error("Unused");
      },
      codeUpgrade: () => ({
        currentRevision: "rev-1",
        transferCost: "transfer",
        async upgrade(target) {
          upgradedTargets.push(target);
          return "upgraded";
        },
      }),
      refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
      runTurnStep,
      until: timers.until,
    };

    try {
      const done = runPreparedSession(boot, inbox, host);
      await waitUntil(() => modelCalls === 2);
      expect(timers.scheduled).toHaveLength(0);

      hooks.get(token)!.push(makeSendPayload("turn 2 with tool call", "rev-2"));
      await waitUntil(() => modelCalls === 4 && timers.scheduled.length === 1);
      expect(upgradedTargets).toEqual([]);

      timers.fireNext();
      await done;
      expect(upgradedTargets).toEqual(["rev-2"]);
    } finally {
      stream.unregister();
      release();
    }
  });

  it("cancels a pending idle upgrade on new arrival and enforces minIntervalMs cooldown", async () => {
    let modelCalls = 0;
    const agent = await createAgent({
      experimental: {
        harness: createCodeUpgradeHarness({ afterIdleMs: 500, minIntervalMs: 60_000 }),
      },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            modelCalls += 1;
            return textStreamResult(`ok-${modelCalls}`);
          },
          modelId: "debounce-cooldown",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "debounce-cooldown-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const release = holdSessionAgent(agent);
    const stream = openSessionStream("sess-debounce");
    const { hooks, transport } = createManualTransport("run-2");
    const inbox = createSessionInbox(transport);
    const token = sessionCommandHookToken("sess-debounce");
    await inbox.claimSessionHook(token);
    const timers = createControllableTimers();

    const upgradedTargets: string[] = [];
    const runTurnStep = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected runtime call");
      },
      setAttributes: async () => {},
    });
    const boot: SessionBoot = {
      admittedDeliveryKeys: [],
      caller: undefined,
      history: [],
      serializedContext: makeSerializedContext("sess-debounce", agent),
      sessionId: "sess-debounce",
      sessionState: createDurableSessionState({
        session: {
          compaction: {},
          continuationToken: "",
          sessionId: "sess-debounce",
          state: { "eve.codeUpgrade": { lastUpgradedAt: Date.now() } },
        },
      }),
      sessionWritable: stream.writable,
      start: { kind: "parked" },
    };

    const host: SessionHost = {
      applyRunMessages: async () => {
        throw new Error("Unused");
      },
      codeUpgrade: () => ({
        currentRevision: "rev-1",
        transferCost: "transfer",
        async upgrade(target) {
          upgradedTargets.push(target);
          return "upgraded";
        },
      }),
      refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
      runTurnStep,
      until: timers.until,
    };

    try {
      const done = runPreparedSession(boot, inbox, host);
      const beforeMsg1 = Date.now();
      hooks.get(token)!.push(makeSendPayload("msg 1", "rev-2"));
      await waitUntil(() => modelCalls === 1 && timers.scheduled.length === 1);
      const firstUpgradeAt = timers.scheduled[0]!.at;
      expect(firstUpgradeAt - beforeMsg1).toBeGreaterThanOrEqual(50_000);

      hooks.get(token)!.push(makeSendPayload("msg 2 before timer", "rev-3"));
      await waitUntil(() => modelCalls === 2 && timers.scheduled.length === 2);
      expect(upgradedTargets).toEqual([]);

      timers.fireNext();
      timers.fireNext();
      await done;
      expect(upgradedTargets).toEqual(["rev-3"]);
    } finally {
      stream.unregister();
      release();
    }
  });

  it("clears upgrade state without retiring idle serve tasks or retry-looping when upgrade is retained", async () => {
    let modelCalls = 0;
    const agent = await createAgent({
      experimental: {
        harness: createCodeUpgradeHarness({ afterIdleMs: 10, minIntervalMs: 0 }),
      },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            modelCalls += 1;
            return textStreamResult(`retained-${modelCalls}`);
          },
          modelId: "retained-upgrade",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "retained-upgrade-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const release = holdSessionAgent(agent);
    const stream = openSessionStream("sess-retained");
    const { hooks, transport } = createManualTransport("run-3");
    const inbox = createSessionInbox(transport);
    const token = sessionCommandHookToken("sess-retained");
    await inbox.claimSessionHook(token);
    const timers = createControllableTimers();

    const cancelWork = vi.fn(async () => ({ stateDelta: {} }));
    let upgradeAttempts = 0;
    let latestState: ReturnType<typeof createDurableSessionState> | undefined;
    const runTurnStep = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected runtime call");
      },
      setAttributes: async () => {},
    });
    const boot: SessionBoot = {
      admittedDeliveryKeys: [],
      caller: undefined,
      history: [],
      serializedContext: makeSerializedContext("sess-retained", agent),
      sessionId: "sess-retained",
      sessionState: createDurableSessionState({
        session: {
          compaction: {},
          continuationToken: "",
          sessionId: "sess-retained",
          state: {},
        },
      }),
      sessionWritable: stream.writable,
      start: { kind: "parked" },
    };

    const host: SessionHost = {
      applyRunMessages: async () => {
        throw new Error("Unused");
      },
      cancelWork,
      codeUpgrade: (snapshot) => ({
        currentRevision: "rev-1",
        transferCost: "transfer",
        async upgrade() {
          upgradeAttempts += 1;
          latestState = snapshot().sessionState;
          return "retained";
        },
      }),
      refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
      runTurnStep,
      until: timers.until,
    };

    try {
      const done = runPreparedSession(boot, inbox, host);
      hooks.get(token)!.push(makeSendPayload("msg 1", "rev-2"));
      await waitUntil(() => modelCalls === 1 && timers.scheduled.length === 1);

      timers.fireNext();
      await waitUntil(() => upgradeAttempts === 1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(upgradeAttempts).toBe(1);
      expect(cancelWork).not.toHaveBeenCalled();
      expect(readCodeUpgradeState(latestState?.snapshot.session.state)?.observedRevision).toBe(
        "rev-2",
      );

      hooks.get(token)!.push(makeSendPayload("msg 2 after retained", "rev-1"));
      await waitUntil(() => modelCalls === 2);
      expect(upgradeAttempts).toBe(1);

      hooks.get(token)!.push({ deliveryId: "reset-retained", kind: "reset" });
      await done;
    } finally {
      stream.unregister();
      release();
    }
  });

  it("handles HookForceClaimedError cleanly during beginTransfer without failing or disposing the force-claimed hook", async () => {
    let modelCalls = 0;
    const agent = await createAgent({
      experimental: {
        harness: createCodeUpgradeHarness({ afterIdleMs: 10, minIntervalMs: 0 }),
      },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            modelCalls += 1;
            return textStreamResult(`ok-${modelCalls}`);
          },
          modelId: "force-claim-upgrade",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "force-claim-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const release = holdSessionAgent(agent);
    const stream = openSessionStream("sess-force-claim");
    const { disposedTokens, hooks, transport } = createManualTransport("run-4");
    const inbox = createSessionInbox(transport);
    const token = sessionCommandHookToken("sess-force-claim");
    await inbox.claimSessionHook(token);
    const timers = createControllableTimers();

    const runTurnStep = turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected runtime call");
      },
      setAttributes: async () => {},
    });
    const boot: SessionBoot = {
      admittedDeliveryKeys: [],
      caller: undefined,
      history: [],
      serializedContext: makeSerializedContext("sess-force-claim", agent),
      sessionId: "sess-force-claim",
      sessionState: createDurableSessionState({
        session: {
          compaction: {},
          continuationToken: "",
          sessionId: "sess-force-claim",
          state: {},
        },
      }),
      sessionWritable: stream.writable,
      start: { kind: "parked" },
    };

    const host: SessionHost = {
      applyRunMessages: async () => {
        throw new Error("Unused");
      },
      codeUpgrade: () => ({
        currentRevision: "rev-1",
        transferCost: "transfer",
        async upgrade() {
          inbox.beginTransfer?.();
          const forceClaimed = Object.assign(new Error("Hook was force-claimed."), {
            claimedByRunId: "run-successor",
            name: "HookForceClaimedError",
          });
          hooks.get(token)!.fail(forceClaimed);
          await new Promise((resolve) => setTimeout(resolve, 15));
          return "upgraded";
        },
      }),
      refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
      runTurnStep,
      until: timers.until,
    };

    try {
      const done = runPreparedSession(boot, inbox, host);
      hooks.get(token)!.push(makeSendPayload("trigger takeover", "rev-2"));
      await waitUntil(() => modelCalls === 1 && timers.scheduled.length === 1);

      timers.fireNext();
      const result = await done;
      expect(result.isError).not.toBe(true);
      expect(disposedTokens).not.toContain(token);
    } finally {
      stream.unregister();
      release();
    }
  });
});
