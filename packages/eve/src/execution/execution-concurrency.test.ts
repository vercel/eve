import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ContextContainer } from "#context/container.js";
import type { AttachmentStager } from "#context/core-host.js";
import { AuthKey, ConnectionRegistryKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  searchDirectoryCatalog,
  type SearchCandidateCollector,
} from "#execution/catalog/search.js";
import { createStepRuntimeAndStore, type SessionStore } from "#execution/core/step-session.js";
import { admitHumanInput, settleHumanInput } from "#execution/hitl/intake.js";
import { prepareTurnInput } from "#execution/step/intake.js";
import { mintClearance } from "#harness/clearance.js";
import { askApprovals } from "#harness/hitl/index.js";
import { requestCalls, startCall } from "#harness/session-machine/calls.js";
import { applyTransition, sessionView } from "#harness/session-machine/commit.js";
import {
  enterSessionProjection,
  foldPublication,
  stepProjection,
} from "#harness/session-machine/current.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { receive, saveContinuations, suspendStep } from "#harness/session-machine/transitions.js";
import type { HarnessSession, HarnessStepInput, SessionPublication } from "#harness/types.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { SessionEvent } from "#protocol/session-event.js";
import {
  defineHarness,
  type ToolDirectory,
  type ToolDirectoryEntry,
} from "#shared/harness-definition.js";
import { connectionRegistry, connectionTool, fakeConnection } from "#testing/catalog-fixtures.js";
import { captureLogRecords } from "#testing/log-records.js";
import { createWaveTracker, extractCausalDag, VirtualClock } from "#testing/perf-invariants.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user" as const,
};

async function openStepStore(options: {
  readonly continuations?: readonly ReturnType<typeof createResumableToolDriver>[];
  readonly harness?: ReturnType<typeof defineHarness>;
  readonly tools?: Parameters<typeof createCoreAgent>[0]["tools"];
}) {
  const ctx = new ContextContainer();
  const core = createCoreAgent({
    ...(options.harness !== undefined && { harness: options.harness }),
    model: "openai/gpt-5.4",
    ...(options.tools !== undefined && { tools: options.tools }),
  });
  ctx.set(SessionIdKey, "sess-concurrency");
  ctx.set(AuthKey, ALICE);
  ctx.set(SessionKey, {
    auth: { current: ALICE, initiator: ALICE },
    sessionId: "sess-concurrency",
  } as never);
  let session: HarnessSession = {
    compaction: {},
    continuationToken: "tok",
    history: [],
    sessionId: "sess-concurrency",
  };
  enterSessionProjection(ctx, session.state);
  const live = stepProjection(ctx, session.state);
  const publishedCommits: (readonly SessionEvent[])[] = [];
  const publish = async (publication: SessionPublication) => {
    const materialized = foldPublication(ctx, publication);
    if (Array.isArray(materialized)) publishedCommits.push(materialized);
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
  const buildRuntime = (seeded: HarnessSession) =>
    createStepRuntimeAndStore({
      config: {
        capabilities: { requestInput: false },
        ...(options.continuations !== undefined && { continuations: options.continuations }),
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
      session: seeded,
      setFrameworkTools: () => {},
    });
  return { buildRuntime, ctx, live, publish, publishedCommits, session, turnId };
}

async function seedDetachScenario(options: {
  readonly callId: string;
  readonly clock: () => number;
  readonly driver: ReturnType<typeof createResumableToolDriver>;
  readonly started: boolean;
  readonly toolName: string;
  readonly tools?: Parameters<typeof createCoreAgent>[0]["tools"];
}) {
  const setup = await openStepStore({
    continuations: [options.driver],
    ...(options.tools !== undefined && { tools: options.tools }),
  });
  await setup.publish(
    requestCalls([
      {
        action: {
          callId: options.callId,
          input: {},
          kind: "tool-call",
          toolName: options.toolName,
        },
        owner: { turnId: setup.turnId },
      },
    ]),
  );
  if (options.started) {
    await setup.publish(startCall(mintClearance(options.callId, { policy: "auto" })));
  }
  const suspended = await applyTransition(
    setup.session,
    suspendStep(sessionView(setup.live.read(), setup.session.state), {
      event: { sequence: 1, stepIndex: 0, turnId: setup.turnId },
      messages: [
        {
          content: [
            {
              input: {},
              toolCallId: options.callId,
              toolName: options.toolName,
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ],
      tasks: [],
    }),
    setup.publish,
  );
  const withDriver = await applyTransition(
    suspended,
    saveContinuations(sessionView(setup.live.read(), suspended.state), [
      {
        callId: options.callId,
        canBackground: true,
        kind: options.driver.kind,
        onSteer: "keep",
        state: {
          input: {},
          started: true,
          state: { step: 1 },
          toolName: options.toolName,
          turnId: setup.turnId,
        },
        version: 1,
        waiting: { wakeAt: options.clock() + 10_000 },
      },
    ]),
    setup.publish,
  );
  const { runtime, store: rawStore } = setup.buildRuntime(withDriver);
  const tracker = createWaveTracker();
  const trackedStore: SessionStore = {
    ...rawStore,
    apply: (change, messages) =>
      tracker.record("store.apply", () => rawStore.apply(change, messages)),
  };
  setup.publishedCommits.length = 0;
  return { publishedCommits: setup.publishedCommits, rawStore, runtime, trackedStore, tracker };
}

describe("execution concurrency invariants", () => {
  it("searchDirectoryCatalog overlaps describe, extraCollectors, and connections while preserving dedup and unavailable order", async () => {
    captureLogRecords();
    const runSearch = async (hooks: {
      readonly onCollector: () => Promise<void>;
      readonly onDescribe: () => Promise<void>;
      readonly onMcp: () => Promise<void>;
    }) => {
      const deferredEntry: ToolDirectoryEntry = {
        description: "Refund a paid invoice.",
        name: "refund_invoice",
        visibility: "deferred",
      };
      const directory: ToolDirectory = {
        describe: async (name) => {
          await hooks.onDescribe();
          return name === "refund_invoice"
            ? { ...deferredEntry, description: "Described refund invoice." }
            : undefined;
        },
        entries: [deferredEntry],
        has: () => false,
        list: async () => [],
        namespaces: [
          { description: "Linear issues", kind: "connection", name: "linear" },
          { description: "Broken CRM", kind: "connection", name: "crm" },
        ],
      };
      const collector: SearchCandidateCollector = async () => {
        await hooks.onCollector();
        return {
          candidates: [
            {
              description: "Duplicate refund from collector.",
              fullName: "refund_invoice",
              kind: "tool",
              name: "refund_invoice",
              result: () => ({
                description: "Duplicate refund from collector.",
                signature: "refund_invoice(): Promise<unknown>",
                tool: "refund_invoice",
              }),
            },
            {
              description: "Refund policy skill.",
              fullName: "refund-policy",
              kind: "skill",
              name: "refund-policy",
              result: () => ({ description: "Refund policy skill.", skill: "refund-policy" }),
            },
          ],
          unavailable: [{ connection: "skills-remote", error: "skills index offline" }],
        };
      };
      const linear = fakeConnection({
        description: "Linear issues",
        name: "linear",
        tools: [connectionTool("refund_ticket", { type: "object" }, "Linear refund ticket.")],
      });
      const baseGetMeta = linear.client.getToolMetadata;
      linear.client.getToolMetadata = async () => {
        await hooks.onMcp();
        return await baseGetMeta();
      };
      const crm = fakeConnection({ listing: new Error("upstream 502"), name: "crm", tools: [] });
      const ctx = new ContextContainer();
      ctx.set(ConnectionRegistryKey, connectionRegistry([linear, crm]));
      return await searchDirectoryCatalog({
        ctx,
        directory,
        extraCollectors: [collector],
        input: { query: "refund" },
      });
    };

    const dag = await extractCausalDag(
      ["describe:deferred", "collector:skills", "mcp:linear"],
      (enter) =>
        runSearch({
          onCollector: () => enter("collector:skills"),
          onDescribe: () => enter("describe:deferred"),
          onMcp: () => enter("mcp:linear"),
        }),
    );
    expect(dag).toEqual([]);

    const clock = new VirtualClock();
    const output = await clock.drive(
      runSearch({
        onCollector: () => clock.work("collector:skills", 50),
        onDescribe: () => clock.work("describe:deferred", 30),
        onMcp: () => clock.work("mcp:linear", 40),
      }),
    );
    expect(clock.now, clock.formatTimeline()).toBe(50);
    expect(output.searched).toBe(3);
    expect(output.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: "Described refund invoice.",
          tool: "refund_invoice",
        }),
        expect.objectContaining({ skill: "refund-policy" }),
        expect.objectContaining({ tool: "linear__refund_ticket" }),
      ]),
    );
    expect(output.unavailable).toEqual([
      { connection: "skills-remote", error: "skills index offline" },
      { connection: "crm", error: expect.stringContaining("upstream 502") },
    ]);
  });

  it("searchDirectoryCatalog overlaps describe, extraCollectors, and directory.list without a registry", async () => {
    const entry: ToolDirectoryEntry = {
      description: "Refund invoice.",
      name: "refund_invoice",
      visibility: "deferred",
    };
    const dag = await extractCausalDag(
      ["describe:deferred", "collector:skills", "list:deferred"],
      async (enter) => {
        await searchDirectoryCatalog({
          directory: {
            describe: async () => {
              await enter("describe:deferred");
              return entry;
            },
            entries: [entry],
            has: () => false,
            list: async () => {
              await enter("list:deferred");
              return [
                { description: "Refund issue.", name: "linear__refund", visibility: "deferred" },
              ];
            },
            namespaces: [{ description: "Linear", kind: "connection", name: "linear" }],
          },
          extraCollectors: [
            async () => {
              await enter("collector:skills");
              return { candidates: [] };
            },
          ],
          input: { query: "refund" },
        });
      },
    );
    expect(dag).toEqual([]);
  });

  it("prepareTurnInput overlaps stageHistoryAttachments and stageAttachmentsToSandbox in 1 wave", async () => {
    const setup = await openStepStore({});
    const { store } = setup.buildRuntime(setup.session);
    const input: HarnessStepInput = {
      context: ["extra context"],
      history: [{ role: "user", text: "prior turn" }],
      message: "new request",
    };
    const makeAttachments = (tracker: ReturnType<typeof createWaveTracker>): AttachmentStager => ({
      hydrateSandboxAttachments: async (messages) => [...messages],
      stageAttachmentsToSandbox: (content) =>
        tracker.record("stageUser", () =>
          typeof content === "string" ? `staged:${content}` : content,
        ),
      stageHistoryAttachments: (messages) => tracker.record("stageHistory", () => [...messages]),
      stageToolResultMedia: async (messages) => [...messages],
    });

    const tracker = createWaveTracker();
    const turn = await prepareTurnInput(store, input, {
      attachments: makeAttachments(tracker),
      consumedMessage: false,
      ctx: setup.ctx,
    });
    expect(tracker.waves.length, tracker.formatTrace()).toBe(1);
    expect(tracker.waves[0]).toEqual(["stageHistory", "stageUser"]);
    expect(turn.hasUserMessage).toBe(true);
    expect(turn.messages.map((m) => m.content)).toEqual([
      "prior turn",
      "extra context",
      "staged:new request",
    ]);

    const consumedTracker = createWaveTracker();
    const consumedTurn = await prepareTurnInput(store, input, {
      attachments: makeAttachments(consumedTracker),
      consumedMessage: true,
      ctx: setup.ctx,
    });
    expect(consumedTracker.waves).toEqual([["stageHistory"]]);
    expect(consumedTurn.hasUserMessage).toBe(false);
    expect(consumedTurn.message).toBeUndefined();
  });

  it("projectSettledDenials projects multiple denied calls in one batch concurrently", async () => {
    const runDenialProjection = async (enter: (node: string) => Promise<void>) => {
      const setup = await openStepStore({
        harness: defineHarness({
          toolResult: async (ctx, below) => {
            await enter(`deny:${ctx.callId}`);
            await below();
            return { type: "text", value: `projected:${ctx.callId}` };
          },
        }),
        tools: {
          alpha: defineTool({
            approval: always(),
            description: "Alpha.",
            execute: () => "ok",
            inputSchema: z.object({}),
          }),
          beta: defineTool({
            approval: always(),
            description: "Beta.",
            execute: () => "ok",
            inputSchema: z.object({}),
          }),
        },
      });
      await setup.publish(
        requestCalls([
          {
            action: { callId: "a", input: {}, kind: "tool-call", toolName: "alpha" },
            owner: { turnId: setup.turnId },
          },
          {
            action: { callId: "b", input: {}, kind: "tool-call", toolName: "beta" },
            owner: { turnId: setup.turnId },
          },
        ]),
      );
      const asked = await applyTransition(
        setup.session,
        askApprovals(sessionView(setup.live.read(), setup.session.state), {
          event: { sequence: 1, stepIndex: 0, turnId: setup.turnId },
          messages: [],
          requester: ALICE,
          requests: [
            {
              call: { callId: "a", input: {}, toolName: "alpha" },
              interactionId: "req-a",
              request: {
                kind: "approval",
                options: [
                  { id: "approve", label: "Approve" },
                  { id: "deny", label: "Deny" },
                ],
                prompt: "Approve alpha?",
              },
            },
            {
              call: { callId: "b", input: {}, toolName: "beta" },
              interactionId: "req-b",
              request: {
                kind: "approval",
                options: [
                  { id: "approve", label: "Approve" },
                  { id: "deny", label: "Deny" },
                ],
                prompt: "Approve beta?",
              },
            },
          ],
          responseAuthRequiredRequestIds: [],
          tasks: [],
        }),
        setup.publish,
      );
      const { runtime, store } = setup.buildRuntime(asked);
      await store.publish(admitDeliveries([{ deliveryId: "d-deny" }]));
      const intake = await admitHumanInput(
        runtime,
        store,
        {
          answers: [
            {
              deliveryId: "d-deny",
              interactionId: "req-a",
              optionId: "deny",
              responseId: "resp-a",
            },
            {
              deliveryId: "d-deny",
              interactionId: "req-b",
              optionId: "deny",
              responseId: "resp-b",
            },
          ],
          deliveries: [{ deliveryId: "d-deny", parts: [] }],
        },
        { takeQueued: true },
      );
      expect(intake.kind).toBe("run");
      if (intake.kind !== "run") return undefined;
      await settleHumanInput(runtime, store, intake);
      return store.view().turn.batches[0]!;
    };

    expect(await extractCausalDag(["deny:a", "deny:b"], runDenialProjection)).toEqual([]);
    const settledBatch = await runDenialProjection(async () => {});
    expect(settledBatch?.work.a?.phase).toEqual({
      kind: "settled",
      result: { reason: "projected:a", type: "execution-denied" },
    });
    expect(settledBatch?.work.b?.phase).toEqual({
      kind: "settled",
      result: { reason: "projected:b", type: "execution-denied" },
    });
  });

  it("detachResumableContinuation commits detach in 1 store.apply wave while advancing projection for task linkage", async () => {
    let clock = 5_000;
    const worker = defineResumableTool<Record<string, never>, { readonly step: number }, string>({
      canBackground: true,
      description: "Detachable worker.",
      inputSchema: z.object({}),
      onDetach: (state, ctx) => ({
        receipt: "Detached to background.",
        state,
        wait: { wakeAt: ctx.now() + 2_000 },
      }),
      resume: () => ({ done: "finished-in-bg" }),
      start: (_input, ctx) => ({ state: { step: 1 }, wait: { wakeAt: ctx.now() + 10_000 } }),
    });
    const runningDriver = createResumableToolDriver({ now: () => clock });
    const running = await seedDetachScenario({
      callId: "call-1",
      clock: () => clock,
      driver: runningDriver,
      started: true,
      toolName: "worker",
      tools: { worker },
    });
    await runningDriver.detach!(running.runtime, running.trackedStore, "call-1");
    expect(running.tracker.waves.length, running.tracker.formatTrace()).toBe(1);
    expect(running.publishedCommits).toHaveLength(1);
    expect(running.publishedCommits[0]!.map((event) => event.type)).toEqual(["task.started"]);
    expect(running.rawStore.view().projection.view.calls["call-1"]?.taskId).toBe("call-1");
    expect(running.rawStore.view().turn.batches).toEqual([]);
    expect(running.rawStore.view().turn.detached).toHaveLength(1);
    expect(JSON.stringify(running.rawStore.session().history)).toContain("Detached to background.");

    clock += 2_000;
    running.publishedCommits.length = 0;
    await runningDriver.resume(running.runtime, running.rawStore, "call-1");
    expect(running.publishedCommits.flat().map((event) => event.type)).toEqual([
      "call.settled",
      "task.ended",
    ]);

    const unstartedDriver = createResumableToolDriver(
      {
        unregistered_worker: {
          onDetach: (state, ctx) => ({
            receipt: "Detached receipt.",
            state,
            wait: { wakeAt: ctx.now() + 2_000 },
          }),
          resume: () => ({ done: "done" }),
          start: (_input, ctx) => ({ state: { step: 1 }, wait: { wakeAt: ctx.now() + 10_000 } }),
        },
      },
      { now: () => clock },
    );
    const unstarted = await seedDetachScenario({
      callId: "call-req",
      clock: () => clock,
      driver: unstartedDriver,
      started: false,
      toolName: "unregistered_worker",
    });
    await unstartedDriver.detach!(unstarted.runtime, unstarted.trackedStore, "call-req");
    expect(unstarted.tracker.waves.length, unstarted.tracker.formatTrace()).toBe(1);
    expect(unstarted.publishedCommits).toHaveLength(1);
    expect(unstarted.publishedCommits[0]!.map((event) => event.type)).toEqual([
      "task.started",
      "call.settled",
    ]);
    expect(unstarted.rawStore.view().turn.batches).toEqual([]);
    expect(unstarted.rawStore.view().turn.detached).toHaveLength(1);
    expect(JSON.stringify(unstarted.rawStore.session().history)).toContain("Detached receipt.");
  });
});
