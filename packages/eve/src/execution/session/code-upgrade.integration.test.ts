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
  type SessionStart,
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

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  resetTestRealm();
});

interface ManualHook extends InboxHook {
  push(payload: SessionInboxPayload): void;
  close(): void;
}

function createManualTransport(ownerRunId: string) {
  const hooks = new Map<string, ManualHook>();
  const transport: SessionInboxTransport<ManualHook> = {
    open(token) {
      const queue: (
        | { readonly kind: "value"; readonly value: SessionInboxPayload }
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
            yield next.value;
          }
        },
      };
      hooks.set(token, hook);
      return hook;
    },
    async confirm() {},
    async dispose(hook) {
      hook.close();
    },
    ownerRunId: () => ownerRunId,
  };
  return { hooks, transport };
}

function createControllableTimers() {
  const scheduled: { readonly at: number; resolve: () => void }[] = [];
  return {
    scheduled,
    until: (at: number) =>
      new Promise<void>((resolve) => {
        scheduled.push({ at, resolve });
      }),
    fireNext() {
      const next = scheduled.shift();
      if (next === undefined) throw new Error("No timer scheduled.");
      next.resolve();
      return next.at;
    },
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition.");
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

async function createUpgradeSessionFixture(options: {
  readonly afterIdleMs: number;
  readonly cancelWork?: SessionHost["cancelWork"];
  readonly extraContext?: Record<string, unknown>;
  readonly initialState?: Record<string, unknown>;
  readonly minIntervalMs: number;
  readonly modelCallsPerStep?: number;
  readonly onUpgrade: (
    target: string,
    snapshot: ReturnType<Parameters<NonNullable<SessionHost["codeUpgrade"]>>[0]>,
  ) => Promise<"retained" | "upgraded">;
  readonly respond: (callIndex: number) => ReturnType<typeof textStreamResult>;
  readonly sessionId: string;
  readonly start?: SessionStart;
  readonly tools?: Parameters<typeof createAgent>[0]["tools"];
}) {
  let modelCalls = 0;
  const baseAgent = await createAgent({
    experimental: {
      harness: createCodeUpgradeHarness({
        afterIdleMs: options.afterIdleMs,
        minIntervalMs: options.minIntervalMs,
      }),
    },
    model: markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          modelCalls += 1;
          return options.respond(modelCalls);
        },
        modelId: `scripted-${options.sessionId}`,
        provider: "eve-test",
      }),
    ),
    modelContextWindowTokens: 200_000,
    name: `agent-${options.sessionId}`,
    sandbox: JustBashSandbox.environment(),
    ...(options.tools !== undefined && { tools: options.tools }),
  });
  const agent: SessionAgent =
    options.modelCallsPerStep === undefined
      ? baseAgent
      : {
          ...baseAgent,
          settings: { ...baseAgent.settings, modelCallsPerStep: options.modelCallsPerStep },
        };
  cleanups.push(holdSessionAgent(agent));

  const lines = createStoredLineStore(createMemoryStorage());
  const writable = lines.open(options.sessionId);
  cleanups.push(registerSessionLineStore(options.sessionId, lines));

  const { hooks, transport } = createManualTransport(`run-${options.sessionId}`);
  const inbox = createSessionInbox(transport);
  const token = sessionCommandHookToken(options.sessionId);
  await inbox.claimSessionHook(token);
  const timers = createControllableTimers();

  const [refKey, refValue] = writeAgentReference(agent.reference);
  const boot: SessionBoot = {
    admittedDeliveryKeys: [],
    caller: undefined,
    history: [],
    serializedContext: {
      "eve.auth": null,
      "eve.channel": { kind: "http", state: {} },
      "eve.sessionId": options.sessionId,
      "eve.stateLayout": 1,
      [refKey]: refValue,
      ...options.extraContext,
    },
    sessionId: options.sessionId,
    sessionState: createDurableSessionState({
      session: {
        compaction: {},
        continuationToken: "",
        sessionId: options.sessionId,
        state: options.initialState ?? {},
      },
    }),
    sessionWritable: writable,
    start: options.start ?? { kind: "parked" },
  };
  const host: SessionHost = {
    applyRunMessages: async () => {
      throw new Error("Unused");
    },
    ...(options.cancelWork !== undefined && { cancelWork: options.cancelWork }),
    codeUpgrade: (snapshot) => ({
      currentRevision: "rev-1",
      transferCost: "transfer",
      upgrade: (target) => options.onUpgrade(target, snapshot()),
    }),
    refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
    runTurnStep: turnStepOn({
      createRuntime: () => {
        throw new Error("Unexpected runtime call");
      },
      setAttributes: async () => {},
    }),
    until: timers.until,
  };

  return {
    get modelCalls() {
      return modelCalls;
    },
    done: runPreparedSession(boot, inbox, host),
    push: (payload: SessionInboxPayload) => hooks.get(token)!.push(payload),
    timers,
  };
}

describe("runPreparedSession + turnStep code upgrade regressions", () => {
  it("preserves observedRevision across multi-step tool-call turns despite stale Turn 1 ChannelDeliveryKey", async () => {
    const upgradedTargets: string[] = [];
    const fixture = await createUpgradeSessionFixture({
      afterIdleMs: 5_000,
      extraContext: {
        "eve.channelDelivery": createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "rev-1",
        }),
      },
      minIntervalMs: 0,
      modelCallsPerStep: 1,
      onUpgrade: async (target) => {
        upgradedTargets.push(target);
        return "upgraded";
      },
      respond: (call) =>
        call === 1 || call === 3
          ? toolCallStreamResult({ input: "{}", toolCallId: `call-${call}`, toolName: "whoami" })
          : textStreamResult(`reply-${call}`),
      sessionId: "sess-multistep",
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
      tools: {
        whoami: defineTool({
          description: "Returns version.",
          execute: async () => ({ rev: "rev-1" }),
          inputSchema: z.object({}),
        }),
      },
    });

    await waitUntil(() => fixture.modelCalls === 2);
    expect(fixture.timers.scheduled).toHaveLength(0);

    fixture.push(makeSendPayload("turn 2 with tool call", "rev-2"));
    await waitUntil(() => fixture.modelCalls === 4 && fixture.timers.scheduled.length === 1);
    expect(upgradedTargets).toEqual([]);

    fixture.timers.fireNext();
    await fixture.done;
    expect(upgradedTargets).toEqual(["rev-2"]);
  });

  it("cancels a pending idle upgrade on new arrival and enforces minIntervalMs cooldown", async () => {
    const upgradedTargets: string[] = [];
    const fixture = await createUpgradeSessionFixture({
      afterIdleMs: 500,
      initialState: { "eve.codeUpgrade": { lastUpgradedAt: Date.now() } },
      minIntervalMs: 60_000,
      onUpgrade: async (target) => {
        upgradedTargets.push(target);
        return "upgraded";
      },
      respond: (call) => textStreamResult(`ok-${call}`),
      sessionId: "sess-debounce",
    });

    const beforeMsg1 = Date.now();
    fixture.push(makeSendPayload("msg 1", "rev-2"));
    await waitUntil(() => fixture.modelCalls === 1 && fixture.timers.scheduled.length === 1);
    expect(fixture.timers.scheduled[0]!.at - beforeMsg1).toBeGreaterThanOrEqual(50_000);

    fixture.push(makeSendPayload("msg 2 before timer", "rev-3"));
    await waitUntil(() => fixture.modelCalls === 2);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(upgradedTargets).toEqual([]);
    expect(fixture.timers.scheduled.length).toBeGreaterThanOrEqual(1);

    while (fixture.timers.scheduled.length > 0) fixture.timers.fireNext();
    await fixture.done;
    expect(upgradedTargets).toEqual(["rev-3"]);
  });

  it("clears upgrade state without retiring idle serve tasks or retry-looping when upgrade is retained", async () => {
    const cancelWork = vi.fn(async () => ({ stateDelta: {} }));
    let upgradeAttempts = 0;
    let observedInSnapshot: string | undefined;
    const fixture = await createUpgradeSessionFixture({
      afterIdleMs: 10,
      cancelWork,
      initialState: {
        "eve.harness.turnState": {
          batches: [],
          detached: [
            {
              callId: "call-serve-1",
              detached: true,
              kind: "workflow-tool",
              onSteer: "keep",
              state: {
                activeCalls: [],
                hookToken: "eve:task:sess-retained:serve-1",
                resumable: true,
                runId: "wrun_serve_1",
                started: true,
                taskId: "serve_echo-idle1",
                taskKind: "tool",
                toolName: "serve_echo",
              },
              task: {
                holdsTurn: false,
                keepTaskOpen: true,
                resumable: true,
                status: "idle",
                taskId: "serve_echo-idle1",
                taskKind: "tool",
                toolName: "serve_echo",
              },
              version: 1,
              waiting: { hookTokens: ["eve:task:sess-retained:serve-1"] },
            },
          ],
          remembered: {},
        },
      },
      minIntervalMs: 0,
      onUpgrade: async (_target, snapshot) => {
        upgradeAttempts += 1;
        observedInSnapshot = readCodeUpgradeState(
          snapshot.sessionState.snapshot.session.state,
        )?.observedRevision;
        return "retained";
      },
      respond: (call) => textStreamResult(`retained-${call}`),
      sessionId: "sess-retained",
    });

    fixture.push(makeSendPayload("msg 1", "rev-2"));
    await waitUntil(() => fixture.modelCalls === 1 && fixture.timers.scheduled.length === 1);

    fixture.timers.fireNext();
    await waitUntil(() => upgradeAttempts === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(upgradeAttempts).toBe(1);
    expect(cancelWork).not.toHaveBeenCalled();
    expect(observedInSnapshot).toBe("rev-2");

    fixture.push(makeSendPayload("msg 2 after retained", "rev-1"));
    await waitUntil(() => fixture.modelCalls === 2);
    expect(upgradeAttempts).toBe(1);

    fixture.push({ deliveryId: "reset-retained", kind: "reset" });
    await fixture.done;
  });
});
