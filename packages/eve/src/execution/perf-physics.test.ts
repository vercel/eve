import "#hosts/register-eve-host.js";

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { toolLayerFor } from "#compiler/stack/tools.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import type { AttachmentStager, HostPorts, ModelCredentialsPort } from "#context/core-host.js";
import { AuthKey, ConnectionRegistryKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { DefinitionsStateKey, readDefinitionsState } from "#definitions/cached-slot.js";
import * as frameModule from "#definitions/frame.js";
import { resolveStep, type HarnessStack } from "#definitions/harness/stack.js";
import * as memoVersionModule from "#definitions/memo-version.js";
import type { DynamicContext } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { checkHistory } from "#execution/compaction/check.js";
import { textCompactionStrategy } from "#execution/compaction/strategies/text.js";
import { runCoreStep } from "#execution/core/core-step.js";
import { createStepRuntimeAndStore } from "#execution/core/step-session.js";
import { admitHumanInput, settleHumanInput } from "#execution/hitl/intake.js";
import {
  foldCompactionSummaryMessages,
  fromAiSdkMessages,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import { applyConversationCacheControl } from "#execution/model-port/prompt-cache.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { repairToolHistory } from "#execution/model-port/tool-history-repair.js";
import { executeCalls, type ExecutableCall } from "#execution/tool-port/call-executor.js";
import { askApprovals } from "#harness/hitl/index.js";
import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { requestCalls } from "#harness/session-machine/calls.js";
import { applyTransition, sessionView } from "#harness/session-machine/commit.js";
import {
  enterSessionProjection,
  foldPublication,
  stepProjection,
} from "#harness/session-machine/current.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { receive } from "#harness/session-machine/transitions.js";
import type { HarnessSession, SessionPublication } from "#harness/types.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import type { BlobRef, PlatformBlobStore } from "#hosts/storage/blobs.js";
import type { CommitLine } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import * as foldModule from "#protocol/session-projection/fold.js";
import * as bytesModule from "#shared/bytes.js";
import { defineHarness } from "#shared/harness-definition.js";
import * as jsonModule from "#shared/json.js";
import * as objectsModule from "#shared/objects.js";
import { sha256BytesHex } from "#shared/sha256.js";
import { connectionRegistry, connectionTool, fakeConnection } from "#testing/catalog-fixtures.js";
import { createWaveTracker, type WaveTracker } from "#testing/perf-invariants.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user" as const,
};

function createTrackedPorts(model: ReturnType<typeof createScriptedModel>["model"]) {
  const tracker = createWaveTracker();
  const rawStorage = memory();
  const storageInner: SessionStorage = {
    cas: (key, version, value) =>
      tracker.record(`storage.cas:${key.split(":", 1)[0]}`, () =>
        rawStorage.cas(key, version, value),
      ),
    delete: (key) =>
      tracker.record(`storage.del:${key.split(":", 1)[0]}`, () => rawStorage.delete(key)),
    deletePrefix: (prefix) =>
      tracker.record(`storage.delPrefix:${prefix.split(":", 1)[0]}`, () =>
        rawStorage.deletePrefix!(prefix),
      ),
    get: (key) => tracker.record(`storage.get:${key.split(":", 1)[0]}`, () => rawStorage.get(key)),
    list: (prefix) =>
      tracker.record(`storage.list:${prefix.split(":", 1)[0]}`, () => rawStorage.list(prefix)),
  };
  const blobMap = new Map<string, Uint8Array>();
  let nextBlobSeq = 0;
  const trackedBlobs: PlatformBlobStore = {
    delete: (id) =>
      tracker.record("blob.delete", () => {
        blobMap.delete(id);
      }),
    get: (ref) =>
      tracker.record("blob.get", () => {
        const stored = blobMap.get(ref.id);
        if (stored === undefined) throw new Error(`Missing blob "${ref.id}".`);
        return stored;
      }),
    put: (bytes) =>
      tracker.record("blob.put", (): BlobRef => {
        const id = `mem-blob-${++nextBlobSeq}`;
        const copy = new Uint8Array(bytes);
        blobMap.set(id, copy);
        return { bytes: copy.byteLength, id, sha256: sha256BytesHex([copy]) };
      }),
  };
  const storage = createBlobSpillStorage(storageInner, trackedBlobs, { thresholdBytes: 8_192 });

  const attachments: AttachmentStager = {
    hydrateSandboxAttachments: (messages) => tracker.record("attach.hydrate", () => [...messages]),
    stageAttachmentsToSandbox: (content) => tracker.record("attach.stageUser", () => content),
    stageHistoryAttachments: (messages) =>
      tracker.record("attach.stageHistory", () => [...messages]),
    stageToolResultMedia: (messages) =>
      tracker.record("attach.stageToolMedia", () => [...messages]),
  };

  const credentials: ModelCredentialsPort = {
    credentialFailureMessage: () => "credential failure",
    credentialedModel: () => tracker.record("creds.model", () => ({ model })),
    prepareModelSignIn: async () => {
      throw new Error("unexpected sign-in");
    },
  };

  const mcpConn = fakeConnection({
    description: "Metrics MCP.",
    name: "metrics",
    tools: [
      connectionTool(
        "snapshot",
        { additionalProperties: false, properties: { region: { type: "string" } }, type: "object" },
        "Fetch metrics snapshot.",
      ),
    ],
  });
  const baseMeta = mcpConn.client.getToolMetadata;
  const baseExec = mcpConn.client.executeTool;
  mcpConn.client.getToolMetadata = () => tracker.record("mcp.getToolMetadata", () => baseMeta());
  mcpConn.client.executeTool = (name, args, opts) =>
    tracker.record(`mcp.executeTool:${name}`, () => baseExec(name, args, opts));
  const registry = connectionRegistry([mcpConn]);

  const hostPorts: HostPorts = {
    auth: {
      modelCredentials: credentials,
    },
    host: {
      attachments,
      stepLifecycle: {
        seedContext: (ctx) => ctx.setVirtualContext(ConnectionRegistryKey, registry),
      },
    },
  };

  return { hostPorts, storage, tracker };
}

function buildRichHistory(messageCount: number): HarnessModelMessage[] {
  const raw: HarnessModelMessage[] = [];
  let exchange = 0;
  while (raw.length < messageCount) {
    const callId = `hist_call_${exchange}`;
    raw.push(createUserMessage("user", `Question ${exchange}: inspect service state.`));
    if (raw.length >= messageCount) break;
    raw.push({
      content: [
        {
          providerOptions: { anthropic: { signature: `sig_${exchange}` } },
          text: `Reasoning about exchange ${exchange}.`,
          type: "reasoning",
        },
        {
          input: { exchange, service: "router" },
          toolCallId: callId,
          toolName: "probe",
          type: "tool-call",
        },
      ],
      role: "assistant",
    });
    if (raw.length >= messageCount) break;
    raw.push({
      content: [
        {
          output: {
            type: "json",
            value: { exchange, ok: true, latencyMs: 12 + (exchange % 7) },
          },
          toolCallId: callId,
          toolName: "probe",
          type: "tool-result",
        },
      ],
      role: "tool",
    });
    if (raw.length >= messageCount) break;
    raw.push({
      content: [{ text: `Completed exchange ${exchange}.`, type: "text" }],
      role: "assistant",
    });
    exchange += 1;
  }
  if (raw.at(-1)?.role === "assistant") {
    const last = raw.at(-1)!;
    if (Array.isArray(last.content) && last.content.some((p) => p.type === "tool-call")) {
      raw.pop();
      raw.push({
        content: [{ text: `Completed exchange ${exchange}.`, type: "text" }],
        role: "assistant",
      });
    }
  }
  return toAiSdkMessages(fromAiSdkMessages(raw)) as HarnessModelMessage[];
}

function assertBoundedRatchet(
  tracker: WaveTracker,
  label: string,
  limits: { readonly maxCalls: number; readonly maxWaves: number },
): void {
  const trace = `${label}\n${tracker.formatTrace()}`;
  expect(tracker.waves.length, trace).toBeLessThanOrEqual(limits.maxWaves);
  expect(tracker.totalCalls(), trace).toBeLessThanOrEqual(limits.maxCalls);
}

describe("performance physics CI gate", () => {
  it("ratchets multi-port I/O waves and total call counts across cold, warm, multi-step tool loop, approval park/resume, and compaction", async () => {
    let scriptedStep = 0;
    const { model } = createScriptedModel(
      (call) => {
        const sys = call.prompt[0];
        if (
          sys?.role === "system" &&
          typeof sys.content === "string" &&
          sys.content.includes("Summarize")
        ) {
          return "Compacted session checkpoint.";
        }
        scriptedStep += 1;
        if (scriptedStep === 1) return "cold-ok";
        if (scriptedStep === 2) return "warm-ok";
        if (scriptedStep === 3) {
          return {
            toolCalls: [
              { id: "loop_local", input: { size: 12_000 }, name: "produce_blob" },
              { id: "loop_mcp", input: { region: "us-east" }, name: "metrics__snapshot" },
            ],
          };
        }
        if (scriptedStep === 4) return "loop-ok";
        if (scriptedStep === 5) {
          return { toolCall: { id: "approve_1", input: { target: "staging" }, name: "deploy" } };
        }
        if (scriptedStep === 6) return "approved-ok";
        return "post-compact-ok";
      },
      { chunkDelayInMs: null, modelId: "claude-sonnet-4-6", provider: "anthropic" },
    );

    const { hostPorts, storage, tracker } = createTrackedPorts(model);
    const assembled = assembleAgentPlanLayers({
      connections: { dynamic: [], hasAny: true, layer: connectionsLayer },
      harness: defineHarness({
        compact: textCompactionStrategy({ thresholdTokens: 4_000 }),
        selectTools: async (ctx, below) => {
          const base = await below();
          const mcpTool = await ctx.resolveLazy("metrics__snapshot");
          return mcpTool ? { ...base, [mcpTool.name]: mcpTool } : base;
        },
      }),
      hooks: [],
      id: "perf-physics-agent",
      instructions: { dynamic: [] },
      memory: [],
      model: { layers: [] },
      schedules: [],
      skills: { dynamic: [] },
      subagents: [],
      tools: { dynamic: [] },
    });

    let clock = 1_700_000_000_000;
    const session = createCoreSession({
      agent: {
        ...assembled,
        id: "perf-physics-agent",
        model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: always(),
            description: "Deploy target.",
            execute: async ({ target }) => ({ deployed: target }),
            inputSchema: z.object({ target: z.string() }),
          }),
          produce_blob: defineTool({
            description: "Produce spillable payload.",
            execute: async ({ size }) => ({ payload: "B".repeat(size) }),
            inputSchema: z.object({ size: z.number() }),
          }),
        },
      },
      hostPorts,
      now: () => (clock += 10),
      sessionId: "perf-physics-session",
      storage,
    });

    try {
      const cold = await session.send("cold turn");
      expect(cold.settledTurn?.output).toBe("cold-ok");
      expect(tracker.formatTrace()).toContain("Wave 1:");
      expect(tracker.formatTrace()).toContain("creds.model");
      expect(tracker.formatTrace()).toContain("attach.stageUser");
      assertBoundedRatchet(tracker, "cold-turn", { maxCalls: 22, maxWaves: 15 });

      tracker.reset();
      const warm = await session.send("warm turn");
      expect(warm.settledTurn?.output).toBe("warm-ok");
      assertBoundedRatchet(tracker, "warm-turn", { maxCalls: 24, maxWaves: 17 });

      tracker.reset();
      const loop = await session.send("run multi-step tool loop");
      expect(loop.settledTurn?.output).toBe("loop-ok");
      const loopTrace = tracker.formatTrace();
      expect(loopTrace).toContain("blob.put");
      expect(loopTrace).toContain("mcp.executeTool:snapshot");
      expect(loopTrace).toContain("attach.hydrate");
      assertBoundedRatchet(tracker, "multi-step-tool-loop", { maxCalls: 61, maxWaves: 41 });

      tracker.reset();
      const parked = await session.send("deploy staging");
      expect(parked.status).toBe("parked");
      expect(parked.openInteractionIds).toHaveLength(1);
      assertBoundedRatchet(tracker, "approval-park", { maxCalls: 34, maxWaves: 23 });

      tracker.reset();
      const resumed = await session.answer(parked.openInteractionIds[0]!, { optionId: "approve" });
      expect(resumed.settledTurn?.output).toBe("approved-ok");
      assertBoundedRatchet(tracker, "approval-resume", { maxCalls: 36, maxWaves: 24 });

      const historyBeforeCompact = await session.history();
      tracker.reset();
      const compacted = await session.compact();
      expect(compacted.status).toBe("idle");
      const historyAfterCompact = await session.history();
      expect(historyAfterCompact.length).toBeLessThan(historyBeforeCompact.length);
      expect(tracker.formatTrace()).toContain("creds.model");
      assertBoundedRatchet(tracker, "compaction", { maxCalls: 25, maxWaves: 19 });
    } finally {
      await session.close();
    }
  });

  it("scales warm long-history step work as O(delta) for codec and token-estimate cache misses and linearly for projection/history folding (H=10 vs H=100)", async () => {
    const measureWarmStep = async (historyCount: number) => {
      const seededHistory = buildRichHistory(historyCount);
      const stepModel = createScriptedModel(
        [{ toolCall: { id: `warm_call_${historyCount}`, input: { n: 1 }, name: "ping" } }, "done"],
        { chunkDelayInMs: null },
      ).model;
      let stepNumber = 0;
      const definedFieldsSpy = vi.spyOn(objectsModule, "definedFields");
      const utf8Spy = vi.spyOn(bytesModule, "utf8ByteLength");
      const foldSpy = vi.spyOn(foldModule, "foldLine");

      const core = createCoreAgent({
        harness: defineHarness({
          call: async (ctx, below) => {
            stepNumber += 1;
            if (stepNumber === 2) {
              definedFieldsSpy.mockClear();
              utf8Spy.mockClear();
              foldSpy.mockClear();
            }
            expect(ctx.request.messages.length).toBeGreaterThanOrEqual(historyCount);
            await ctx.getEstimatedInputTokens();
            return await below();
          },
          request: async (_ctx, below) => await below(),
        }),
        model: stepModel,
        modelContextWindowTokens: 128_000,
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async ({ n }) => ({ pong: n }),
            inputSchema: z.object({ n: z.number() }),
          }),
        },
      });

      const session: HarnessSession = {
        compaction: {},
        continuationToken: `tok-${historyCount}`,
        history: seededHistory,
        sessionId: `long-history-${historyCount}`,
      };

      try {
        const res = await runCoreStep({
          harness: core.harness,
          input: { message: "follow up" },
          resolveModel: core.resolveModel,
          session,
        });
        expect(res.outcome.kind).toBe("settled");
        const step2CodecMisses = definedFieldsSpy.mock.calls.length;
        const step2EstimateMisses = utf8Spy.mock.calls.length;
        const step2Folds = foldSpy.mock.calls.length;

        const appended: HarnessModelMessage[] = [
          ...seededHistory,
          {
            content: [
              {
                input: { n: 2 },
                toolCallId: `delta_${historyCount}`,
                toolName: "ping",
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
          {
            content: [
              {
                output: { type: "json", value: { ok: true } },
                toolCallId: `delta_${historyCount}`,
                toolName: "ping",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
        ];
        const warmedDecoded = fromAiSdkMessages(seededHistory);
        const warmedEncoded = toAiSdkMessages(warmedDecoded);
        estimateTokens(warmedEncoded);

        definedFieldsSpy.mockClear();
        utf8Spy.mockClear();
        const decodedAppended = fromAiSdkMessages(appended);
        const reencodedAppended = toAiSdkMessages(decodedAppended) as HarnessModelMessage[];
        const codecDeltaMisses = definedFieldsSpy.mock.calls.length;

        utf8Spy.mockClear();
        estimateTokens(reencodedAppended);
        const estimateDeltaMisses = utf8Spy.mock.calls.length;

        let projectionPropertyReads = 0;
        const countedMessages = reencodedAppended.map(
          (message) =>
            new Proxy(message, {
              get(target, prop, receiver) {
                projectionPropertyReads += 1;
                return Reflect.get(target, prop, receiver);
              },
            }),
        );
        const repaired = repairToolHistory({ messages: countedMessages });
        const folded = foldCompactionSummaryMessages(repaired.messages);
        const checked = checkHistory(appended, folded, { limit: 1_000_000 });
        const cached = applyConversationCacheControl(checked, { ttl: "5m" });
        expect(cached).toHaveLength(appended.length);

        const rawView = foldModule.emptySessionView();
        let foldLineOps = 0;
        const view = {
          ...rawView,
          turns: new Proxy(rawView.turns, {
            get(target, prop, receiver) {
              foldLineOps += 1;
              return Reflect.get(target, prop, receiver);
            },
            ownKeys(target) {
              foldLineOps += Object.keys(target).length + 1;
              return Reflect.ownKeys(target);
            },
            set(target, prop, value, receiver) {
              foldLineOps += 1;
              return Reflect.set(target, prop, value, receiver);
            },
          }),
        };
        let position = 0;
        for (let i = 0; i < historyCount; i += 1) {
          const turnId = `t-${i}`;
          const rawFacts: readonly Fact[] = [
            {
              data: {
                cause: { deliveryId: `d-${i}` },
                follows: i === 0 ? null : `t-${i - 1}`,
                turnId,
              },
              scope: { turnId },
              type: "turn.started",
            },
            {
              data: { outcome: "completed", turnId },
              scope: { turnId },
              type: "turn.settled",
            },
          ];
          const facts: Fact[] = rawFacts.map(
            (fact) =>
              new Proxy(fact, {
                get(target, prop, receiver) {
                  foldLineOps += 1;
                  return Reflect.get(target, prop, receiver);
                },
              }),
          );
          const line: CommitLine<Fact> = new Proxy(
            { at: "2026-01-01T00:00:00.000Z", facts },
            {
              get(target, prop, receiver) {
                foldLineOps += 1;
                return Reflect.get(target, prop, receiver);
              },
            },
          );
          foldModule.foldLine(view, line, position);
          position += 1;
        }
        expect(view.session.turnCount).toBe(historyCount);
        expect(view.session.latestTurnId).toBe(`t-${historyCount - 1}`);
        expect(Object.keys(rawView.turns)).toHaveLength(historyCount);
        expect(rawView.turns[`t-${historyCount - 1}`]?.status).toBe("settled");
        expect(rawView.turns[`t-${historyCount - 1}`]?.outcome).toBe("completed");

        return {
          codecDeltaMisses,
          estimateDeltaMisses,
          foldLineOps,
          projectionPropertyReads,
          step2CodecMisses,
          step2EstimateMisses,
          step2Folds,
        };
      } finally {
        definedFieldsSpy.mockRestore();
        utf8Spy.mockRestore();
        foldSpy.mockRestore();
      }
    };

    const small = await measureWarmStep(10);
    const large = await measureWarmStep(100);

    expect(large.codecDeltaMisses - small.codecDeltaMisses).toBeLessThanOrEqual(4);
    expect(large.estimateDeltaMisses - small.estimateDeltaMisses).toBeLessThanOrEqual(4);
    expect(large.step2CodecMisses - small.step2CodecMisses).toBeLessThanOrEqual(4);
    expect(large.step2EstimateMisses - small.step2EstimateMisses).toBeLessThanOrEqual(4);
    expect(large.step2Folds - small.step2Folds).toBeLessThanOrEqual(4);
    expect(small.projectionPropertyReads).toBeGreaterThan(0);
    expect(large.projectionPropertyReads / small.projectionPropertyReads).toBeLessThanOrEqual(12);
    expect(small.foldLineOps).toBeGreaterThan(0);
    expect(large.foldLineOps / small.foldLineOps).toBeLessThanOrEqual(12);
  });

  it("scales partial dynamic catalog updates (k=3 changed tools + turn-keyed memo refresh) as O(k) for digests and O(1) for state writes across N=10 vs N=100", async () => {
    const CHANGED_COUNT = 3;
    const schema = z.object({ query: z.string() });

    const measurePartialUpdate = async (count: number) => {
      const revisions = Array.from({ length: count }, () => 1);
      const cachedDefs = Array.from({ length: count }, (_, i) =>
        defineTool({
          description: `Catalog tool ${i} v1.`,
          execute: async () => `ok:${i}`,
          inputSchema: schema,
        }),
      );
      const layers = Array.from({ length: count }, (_, i) =>
        toolLayerFor({
          evaluate: async (ctx: DynamicContext) => {
            const rev = revisions[i]!;
            await ctx.memo([`turn-rev-${rev}`, `tool:${i}`], async () => ({ i, rev }));
            return { [`cat_tool_${i}`]: cachedDefs[i]! };
          },
          kind: "tool",
          logicalPath: `tools/cat-${i}.ts`,
          slug: `cat-${i}`,
          sourceId: `tools/cat-${i}.ts`,
          sourceKind: "module",
        }),
      );
      const stack: HarnessStack = { activeStages: 0, layers, naked: false };
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, `partial-catalog-${count}`);
      enterSessionProjection(ctx, undefined);

      const runStepOnce = () =>
        contextStorage.run(ctx, () =>
          resolveStep(
            { config: { harness: stack }, ctx, finalReplyOnly: false, session: {} },
            {
              evaluate: { conversation: [{ content: "go", role: "user" }] },
              evaluateTurnContext: false,
            },
          ),
        );

      await runStepOnce();

      let stateWrites = 0;
      const origSet = ctx.set.bind(ctx);
      const setSpy = vi.spyOn(ctx, "set").mockImplementation((key, value) => {
        if (key.name === DefinitionsStateKey.name) stateWrites += 1;
        return origSet(key, value);
      });
      const frameSpy = vi.spyOn(frameModule, "sessionFrameOf");
      const digestSpy = vi.spyOn(memoVersionModule, "digestOf");
      const digestListSpy = vi.spyOn(memoVersionModule, "digestCanonicalList");
      const parseSpy = vi.spyOn(jsonModule, "parseJsonValue");

      try {
        for (let i = 0; i < CHANGED_COUNT; i += 1) {
          revisions[i] = 2;
          cachedDefs[i] = defineTool({
            description: `Catalog tool ${i} v2.`,
            execute: async () => `ok:${i}:v2`,
            inputSchema: schema,
          });
        }
        const updated = await runStepOnce();
        expect((await updated.draft.tools()).entries.size).toBe(count);
        expect(Object.keys(readDefinitionsState(ctx).slots ?? {})).toHaveLength(count);
        return {
          digestCalls: digestSpy.mock.calls.length,
          digestListCalls: digestListSpy.mock.calls.length,
          frameCalls: frameSpy.mock.calls.length,
          parseCalls: parseSpy.mock.calls.length,
          stateWrites,
        };
      } finally {
        setSpy.mockRestore();
        frameSpy.mockRestore();
        digestSpy.mockRestore();
        digestListSpy.mockRestore();
        parseSpy.mockRestore();
      }
    };

    const small = await measurePartialUpdate(10);
    const large = await measurePartialUpdate(100);

    expect(small.stateWrites).toBe(1);
    expect(large.stateWrites).toBe(1);
    expect(small.frameCalls).toBe(1);
    expect(large.frameCalls).toBe(1);
    expect(large.digestCalls).toBe(small.digestCalls);
    expect(large.digestListCalls).toBe(CHANGED_COUNT);
    expect(small.digestListCalls).toBe(CHANGED_COUNT);
    expect(large.parseCalls).toBe(CHANGED_COUNT);
    expect(small.parseCalls).toBe(CHANGED_COUNT);
  });

  it("executes M=2 vs M=20 concurrent tool calls and denied call projections in 1 concurrent wave with linear call counts", async () => {
    const measureParallelExecution = async (batchSize: number) => {
      const execTracker = createWaveTracker();
      const tools = Object.fromEntries(
        Array.from({ length: batchSize }, (_, i) => [
          `worker_${i}`,
          defineTool({
            description: `Worker ${i}.`,
            execute: () => execTracker.record(`exec:worker_${i}`, () => ({ index: i })),
            inputSchema: z.object({}),
          }),
        ]),
      );
      const core = createCoreAgent({ model: "openai/gpt-5.4", tools });
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, `batch-exec-${batchSize}`);
      ctx.set(AuthKey, ALICE);
      ctx.set(SessionKey, {
        auth: { current: ALICE, initiator: ALICE },
        sessionId: `batch-exec-${batchSize}`,
      } as never);
      let session: HarnessSession = {
        compaction: {},
        continuationToken: "tok",
        history: [],
        sessionId: `batch-exec-${batchSize}`,
      };
      enterSessionProjection(ctx, session.state);
      const live = stepProjection(ctx, session.state);
      let publishCalls = 0;
      const publish = async (publication: SessionPublication) => {
        publishCalls += 1;
        foldPublication(ctx, publication);
      };
      await publish(admitDeliveries([{ deliveryId: "d-open" }]));
      session = await applyTransition(
        session,
        receive(sessionView(live.read(), session.state), {
          deliveries: [{ deliveryId: "d-open", parts: [{ kind: "text", text: "go" }] }],
        }),
        publish,
      );
      const turnId = sessionView(live.read(), session.state).projection.view.session.latestTurnId!;
      const resolved = await contextStorage.run(ctx, () =>
        resolveStep({ config: { harness: core.harness }, ctx, finalReplyOnly: false, session }),
      );
      const toolTable = await resolved.draft.tools();
      const toolMap = new Map(
        [...toolTable.entries.entries()].map(([name, entry]) => [name, entry.definition]),
      );
      const calls: ExecutableCall[] = Array.from({ length: batchSize }, (_, i) => ({
        callId: `call_${i}`,
        input: {},
        toolName: `worker_${i}`,
      }));
      await publish(
        requestCalls(
          calls.map((c) => ({
            action: {
              callId: c.callId,
              input: {},
              kind: "tool-call" as const,
              toolName: c.toolName,
            },
            owner: { turnId },
          })),
        ),
      );
      publishCalls = 0;
      const batch = await executeCalls(calls, {
        abortSignal: undefined,
        ctx,
        messages: [],
        mode: "evaluate",
        publish,
        tools: toolMap,
      });
      expect(batch.settled).toHaveLength(batchSize);
      return {
        execWaves: execTracker.waves.length,
        firstWaveCount: execTracker.waves[0]?.length ?? 0,
        publishCalls,
        trace: execTracker.formatTrace(),
      };
    };

    const execSmall = await measureParallelExecution(2);
    const execLarge = await measureParallelExecution(20);
    expect(execSmall.execWaves, execSmall.trace).toBe(1);
    expect(execSmall.firstWaveCount, execSmall.trace).toBe(2);
    expect(execLarge.execWaves, execLarge.trace).toBe(1);
    expect(execLarge.firstWaveCount, execLarge.trace).toBe(20);
    expect(execLarge.publishCalls / execSmall.publishCalls).toBeLessThanOrEqual(12);

    const measureParallelDenials = async (batchSize: number) => {
      const denyTracker = createWaveTracker();
      const tools = Object.fromEntries(
        Array.from({ length: batchSize }, (_, i) => [
          `gated_${i}`,
          defineTool({
            approval: always(),
            description: `Gated ${i}.`,
            execute: () => "ok",
            inputSchema: z.object({}),
          }),
        ]),
      );
      const core = createCoreAgent({
        harness: defineHarness({
          toolResult: async (ctx, below) => {
            await denyTracker.record(`deny:${ctx.callId}`, async () => {
              await below();
            });
            return { type: "text", value: `denied:${ctx.callId}` };
          },
        }),
        model: "openai/gpt-5.4",
        tools,
      });
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, `batch-deny-${batchSize}`);
      ctx.set(AuthKey, ALICE);
      ctx.set(SessionKey, {
        auth: { current: ALICE, initiator: ALICE },
        sessionId: `batch-deny-${batchSize}`,
      } as never);
      let session: HarnessSession = {
        compaction: {},
        continuationToken: "tok",
        history: [],
        sessionId: `batch-deny-${batchSize}`,
      };
      enterSessionProjection(ctx, session.state);
      const live = stepProjection(ctx, session.state);
      const publish = async (publication: SessionPublication) => {
        foldPublication(ctx, publication);
      };
      await publish(admitDeliveries([{ deliveryId: "d-open" }]));
      session = await applyTransition(
        session,
        receive(sessionView(live.read(), session.state), {
          deliveries: [{ deliveryId: "d-open", parts: [{ kind: "text", text: "go" }] }],
        }),
        publish,
      );
      const turnId = sessionView(live.read(), session.state).projection.view.session.latestTurnId!;
      await publish(
        requestCalls(
          Array.from({ length: batchSize }, (_, i) => ({
            action: {
              callId: `c_${i}`,
              input: {},
              kind: "tool-call" as const,
              toolName: `gated_${i}`,
            },
            owner: { turnId },
          })),
        ),
      );
      const asked = await applyTransition(
        session,
        askApprovals(sessionView(live.read(), session.state), {
          event: { sequence: 1, stepIndex: 0, turnId },
          messages: [],
          requester: ALICE,
          requests: Array.from({ length: batchSize }, (_, i) => ({
            call: { callId: `c_${i}`, input: {}, toolName: `gated_${i}` },
            interactionId: `req_${i}`,
            request: {
              kind: "approval" as const,
              options: [
                { id: "approve", label: "Approve" },
                { id: "deny", label: "Deny" },
              ],
              prompt: `Approve gated_${i}?`,
            },
          })),
          responseAuthRequiredRequestIds: [],
          tasks: [],
        }),
        publish,
      );
      const { runtime, store } = createStepRuntimeAndStore({
        config: {
          capabilities: { requestInput: false },
          ctx,
          harness: core.harness,
          resolveModel: core.resolveModel,
        },
        ctx,
        emit: undefined,
        instrumentation: undefined,
        isFrameworkTool: () => false,
        live,
        publish,
        session: asked,
        setFrameworkTools: () => {},
      });
      await store.publish(admitDeliveries([{ deliveryId: "d-deny" }]));
      const intake = await admitHumanInput(
        runtime,
        store,
        {
          answers: Array.from({ length: batchSize }, (_, i) => ({
            deliveryId: "d-deny",
            interactionId: `req_${i}`,
            optionId: "deny",
            responseId: `resp_${i}`,
          })),
          deliveries: [{ deliveryId: "d-deny", parts: [] }],
        },
        { takeQueued: true },
      );
      expect(intake.kind).toBe("run");
      if (intake.kind === "run") {
        await settleHumanInput(runtime, store, intake);
      }
      const settledWork = store.view().turn.batches[0]!.work;
      expect(Object.keys(settledWork)).toHaveLength(batchSize);
      return {
        denyWaves: denyTracker.waves.length,
        firstWaveCount: denyTracker.waves[0]?.length ?? 0,
        trace: denyTracker.formatTrace(),
      };
    };

    const denySmall = await measureParallelDenials(2);
    const denyLarge = await measureParallelDenials(20);
    expect(denySmall.denyWaves, denySmall.trace).toBe(1);
    expect(denySmall.firstWaveCount, denySmall.trace).toBe(2);
    expect(denyLarge.denyWaves, denyLarge.trace).toBe(1);
    expect(denyLarge.firstWaveCount, denyLarge.trace).toBe(20);
  });
});
