import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { stampSessionIdentity } from "#hosts/workflow/session/owner-boot.js";
import { turnStepOn, type SessionStepHost } from "#hosts/workflow/session/turn-step.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { EveAttributeValue } from "#shared/normalize-attributes.js";
import { defineTool } from "#tools/definition.js";

const routes = [POST("/messages", async () => new Response(null, { status: 204 }))];

function createSinkWritable(): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write() {},
  });
}

async function drainPendingTurns(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
}

function createTurnStepInput(
  agent: SessionAgent,
  sessionId: string,
  message: string,
  channelKind = "channel:chat",
) {
  const continuationToken = `${channelKind}:${sessionId}`;
  const initial = createInitialSessionValues({ continuationToken, sessionId });
  const [refKey, refValue] = writeAgentReference(agent.reference);
  return {
    history: initial.history,
    input: {
      delivery: {
        deliveryMetadata: [
          {
            ...createChannelDeliveryMetadata({
              channelKind,
              channelName: "chat",
            }),
            payloadIndex: 0,
          },
        ],
        kind: "deliver" as const,
        payloads: [{ message }],
      },
    },
    serializedContext: stampSessionIdentity(
      {
        [refKey]: refValue,
        "eve.auth": null,
        "eve.stateLayout": 1,
        "eve.channel": { kind: channelKind, state: {} },
        "eve.channelDelivery": {
          channelKind,
          channelName: "test",
          deliveryId: "delivery-initial",
        },
        "eve.continuationToken": continuationToken,
      },
      sessionId,
    ),
    sessionState: initial.state,
    sessionWritable: createSinkWritable(),
  };
}

function createStepHost(setAttributes: SessionStepHost["setAttributes"]): SessionStepHost {
  return {
    createRuntime: () => {
      throw new Error("Unexpected createRuntime call in turnStepOn usage test");
    },
    setAttributes,
  };
}

describe("turnStepOn usage attributes", () => {
  it("coalesces a multi-call step into one usage write overlapping channel drain and waits before returning", async () => {
    const drainStarted = Promise.withResolvers<void>();
    const drainGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();

    const usageWrites: Array<Record<string, EveAttributeValue>> = [];
    let toolCalls = 0;
    let usageWritesBeforeSecondCall: number | undefined;

    const lookup = defineTool({
      description: "Look up an item",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        toolCalls += 1;
        return { found: id };
      },
    });

    const channel = defineChannel({
      routes,
      events: {
        "turn.settled"(_event, ctx) {
          ctx.waitUntil(
            (async () => {
              drainStarted.resolve();
              await drainGate.promise;
            })(),
          );
        },
      },
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      defaultTools: false,
      experimental: { workflow: { modelCallsPerStep: 4 } },
      model: defineDynamic(() => ({
        model: mockModel(({ toolResults }) => {
          if (toolResults.length === 0) {
            return {
              toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }],
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          }
          usageWritesBeforeSecondCall = usageWrites.length;
          return {
            text: "Done.",
            usage: { inputTokens: 20, outputTokens: 8 },
          };
        }),
        modelContextWindowTokens: 200_000,
      })),
      name: "usage-coalesce-multi-call",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: { lookup },
    });

    const release = holdSessionAgent(agent);
    try {
      const runStep = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.input_tokens" in attributes) {
            usageWrites.push(attributes);
            usageStarted.resolve();
            await usageGate.promise;
          }
        }),
      );

      let settled = false;
      const stepPromise = runStep(
        createTurnStepInput(agent, "sess-multi-call", "Look it up."),
      ).then((result) => {
        settled = true;
        return result;
      });

      try {
        await drainStarted.promise;
        await usageStarted.promise;

        expect(toolCalls).toBe(1);
        expect(usageWritesBeforeSecondCall).toBe(0);
        expect(usageWrites).toHaveLength(1);
        expect(usageWrites[0]).toMatchObject({
          "$eve.input_tokens": 30,
          "$eve.model": "eve-mock/model",
          "$eve.output_tokens": 13,
        });
        expect(usageWrites[0]?.["$eve.tool_count"]).toBeGreaterThanOrEqual(1);

        drainGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        usageGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("parked");
        expect(usageWrites).toHaveLength(1);
      } finally {
        drainGate.resolve();
        usageGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    } finally {
      release();
    }
  });

  it("starts a single-call step's usage write before turn settlement finishes and without waiting on title", async () => {
    const settleStarted = Promise.withResolvers<void>();
    const settleGate = Promise.withResolvers<void>();
    const titleGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();

    const titleWrites: Array<Record<string, EveAttributeValue>> = [];
    const usageWrites: Array<Record<string, EveAttributeValue>> = [];

    const channel = defineChannel({
      routes,
      events: {
        async "turn.settled"() {
          settleStarted.resolve();
          await settleGate.promise;
        },
      },
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      defaultTools: false,
      model: defineDynamic(() => ({
        model: mockModel(() => ({
          text: "Hello.",
          usage: { inputTokens: 7, outputTokens: 3 },
        })),
        modelContextWindowTokens: 200_000,
      })),
      name: "usage-overlap-single-call",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });

    const release = holdSessionAgent(agent);
    try {
      const runStep = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.title" in attributes) {
            titleWrites.push(attributes);
            await titleGate.promise;
            return;
          }
          if ("$eve.input_tokens" in attributes) {
            usageWrites.push(attributes);
            usageStarted.resolve();
            await usageGate.promise;
          }
        }),
      );

      let settled = false;
      const stepPromise = runStep(createTurnStepInput(agent, "sess-single-call", "Say hi.")).then(
        (result) => {
          settled = true;
          return result;
        },
      );

      try {
        await settleStarted.promise;
        await usageStarted.promise;

        expect(titleWrites).toHaveLength(1);
        expect(usageWrites).toHaveLength(1);
        expect(usageWrites[0]).toMatchObject({
          "$eve.input_tokens": 7,
          "$eve.model": "eve-mock/model",
          "$eve.output_tokens": 3,
        });

        settleGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        titleGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        usageGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("parked");
        expect(usageWrites).toHaveLength(1);
      } finally {
        settleGate.resolve();
        titleGate.resolve();
        usageGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    } finally {
      release();
    }
  });

  it("flushes earlier call usage when a later call in the batch cancels without waiting behind title", async () => {
    const titleGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageGate = Promise.withResolvers<void>();
    const abortController = new AbortController();

    const usageWrites: Array<Record<string, EveAttributeValue>> = [];
    let modelCalls = 0;

    const lookup = defineTool({
      description: "Look up an item",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ found: id }),
    });

    const channel = defineChannel({
      routes,
      events: {
        "turn.started"() {},
      },
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      defaultTools: false,
      experimental: { workflow: { modelCallsPerStep: 4 } },
      model: defineDynamic(() => ({
        model: mockModel(() => {
          modelCalls += 1;
          if (modelCalls === 1) {
            return {
              toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }],
              usage: { inputTokens: 12, outputTokens: 4 },
            };
          }
          abortController.abort();
          return {
            text: "Cancelled before finishing.",
            usage: { inputTokens: 99, outputTokens: 99 },
          };
        }),
        modelContextWindowTokens: 200_000,
      })),
      name: "usage-flush-on-cancel",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: { lookup },
    });

    const release = holdSessionAgent(agent);
    try {
      const runStep = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.title" in attributes) {
            await titleGate.promise;
            return;
          }
          if ("$eve.input_tokens" in attributes) {
            usageWrites.push(attributes);
            usageStarted.resolve();
            await usageGate.promise;
          }
        }),
      );

      let settled = false;
      const stepPromise = runStep({
        ...createTurnStepInput(agent, "sess-cancel-batch", "Cancel mid-batch."),
        abortSignal: abortController.signal,
      }).then((result) => {
        settled = true;
        return result;
      });

      try {
        await usageStarted.promise;
        expect(usageWrites).toHaveLength(1);
        expect(usageWrites[0]).toMatchObject({
          "$eve.input_tokens": 12,
          "$eve.output_tokens": 4,
        });

        titleGate.resolve();
        await drainPendingTurns();
        expect(settled).toBe(false);

        usageGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("cancelled");
        expect(usageWrites).toHaveLength(1);
      } finally {
        titleGate.resolve();
        usageGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    } finally {
      release();
    }
  });

  it("starts usage attribute write before inline tool execution finishes without duplicating at step end", async () => {
    const toolStarted = Promise.withResolvers<void>();
    const toolGate = Promise.withResolvers<void>();
    const usageStarted = Promise.withResolvers<void>();
    const usageWrites: Array<Record<string, EveAttributeValue>> = [];

    const channel = defineChannel({
      routes,
      events: {
        "turn.settled"() {},
      },
    });
    const slowTool = defineTool({
      description: "Slow lookup",
      inputSchema: z.object({}),
      async execute() {
        toolStarted.resolve();
        await toolGate.promise;
        return { ok: true };
      },
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      defaultTools: false,
      model: defineDynamic(() => ({
        model: mockModel(() => ({
          toolCalls: [{ id: "call-1", input: {}, name: "slow_tool" }],
          usage: { inputTokens: 19, outputTokens: 6 },
        })),
        modelContextWindowTokens: 200_000,
      })),
      name: "usage-overlap-inline-tools",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: { slow_tool: slowTool },
    });

    const release = holdSessionAgent(agent);
    try {
      const runStep = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.input_tokens" in attributes) {
            usageWrites.push(attributes);
            usageStarted.resolve();
          }
        }),
      );

      const stepPromise = runStep(
        createTurnStepInput(agent, "sess-inline-overlap", "Run slow tool."),
      );
      try {
        await toolStarted.promise;
        await usageStarted.promise;
        expect(usageWrites).toHaveLength(1);
        expect(usageWrites[0]).toMatchObject({
          "$eve.input_tokens": 19,
          "$eve.output_tokens": 6,
        });

        toolGate.resolve();
        const result = await stepPromise;
        expect(result.action).toBe("continue");
        expect(usageWrites).toHaveLength(1);
      } finally {
        toolGate.resolve();
        await stepPromise.catch(() => undefined);
      }
    } finally {
      release();
    }
  });

  it("writes once for parallel inline tools, waits on an in-flight write, and retries if the early write fails", async () => {
    const channel = defineChannel({ routes, events: { "turn.settled"() {} } });
    let completedTools = 0;
    let allToolsDone = Promise.withResolvers<void>();
    const tool = defineTool({
      description: "Fast parallel lookup",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        completedTools += 1;
        if (completedTools === 3) allToolsDone.resolve();
        return { id };
      },
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      defaultTools: false,
      model: defineDynamic(() => ({
        model: mockModel(() => ({
          toolCalls: [
            { id: "c1", input: { id: "a" }, name: "parallel_tool" },
            { id: "c2", input: { id: "b" }, name: "parallel_tool" },
            { id: "c3", input: { id: "c" }, name: "parallel_tool" },
          ],
          usage: { inputTokens: 25, outputTokens: 10 },
        })),
        modelContextWindowTokens: 200_000,
      })),
      name: "usage-overlap-parallel-and-retry",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: { parallel_tool: tool },
    });

    const release = holdSessionAgent(agent);
    try {
      const slowGate = Promise.withResolvers<void>();
      const slowStarted = Promise.withResolvers<void>();
      const slowWrites: Array<Record<string, EveAttributeValue>> = [];
      let slowSettled = false;
      const runSlow = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.input_tokens" in attributes) {
            slowWrites.push(attributes);
            slowStarted.resolve();
            await slowGate.promise;
          }
        }),
      );
      const slowStep = runSlow(
        createTurnStepInput(agent, "sess-parallel-slow", "Run parallel."),
      ).then((res) => {
        slowSettled = true;
        return res;
      });
      await Promise.all([slowStarted.promise, allToolsDone.promise]);
      await drainPendingTurns();
      expect(slowSettled).toBe(false);
      slowGate.resolve();
      const slowResult = await slowStep;
      expect(slowResult.action).toBe("continue");
      expect(slowWrites).toHaveLength(1);

      completedTools = 0;
      allToolsDone = Promise.withResolvers<void>();
      let attempts = 0;
      const failGate = Promise.withResolvers<void>();
      const failStarted = Promise.withResolvers<void>();
      const runRetry = turnStepOn(
        createStepHost(async (attributes) => {
          if ("$eve.input_tokens" in attributes) {
            attempts += 1;
            if (attempts === 1) {
              failStarted.resolve();
              await failGate.promise;
            }
            throw new Error("transient attr_set error");
          }
        }),
      );
      const retryStep = runRetry(
        createTurnStepInput(agent, "sess-early-fail", "Retry attr write."),
      );
      await Promise.all([failStarted.promise, allToolsDone.promise]);
      await drainPendingTurns();
      failGate.resolve();
      const retryResult = await retryStep;
      expect(retryResult.action).toBe("continue");
      expect(attempts).toBe(2);
    } finally {
      release();
    }
  });
});
