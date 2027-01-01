import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { ResponseSegment } from "#client/session-utils.js";
import { type Channel, defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineState } from "#definitions/authoring/state.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const platformCall = () => new Promise((resolve) => setTimeout(resolve, 30));

const routes = [POST("/messages", async () => new Response(null, { status: 204 }))];

afterEach(() => {
  vi.restoreAllMocks();
});

async function nextTurn(reader: ReadableStreamDefaultReader<SessionStreamEvent>) {
  const segment = new ResponseSegment();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
    if (segment.observe(next.value)) return events;
  }
  throw new Error("Session stream closed before turn settled.");
}

async function converse(input: {
  readonly name: string;
  readonly channel: Channel<any>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly tools?: Readonly<Record<string, unknown>>;
  readonly respond?: Parameters<typeof mockModel>[0];
  readonly followUps?: readonly string[];
}): Promise<void> {
  const agent = await createAgent({
    appRoot: "/virtual/eve-memory-app",
    channels: { chat: input.channel },
    defaultTools: false,
    experimental: { workflow: { modelCallsPerStep: 4 } },
    ...(input.hooks !== undefined && { hooks: input.hooks }),
    limits: { sessionTimeoutMs: false },
    model: defineDynamic(() => ({
      model: mockModel(input.respond ?? "Hi Alice."),
      modelContextWindowTokens: 200_000,
    })),
    name: input.name,
    sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    ...(input.tools !== undefined && { tools: input.tools }),
  });
  const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
  try {
    const token = `channel:chat:${input.name}`;
    const handle = await runtime.createSession({
      adapter: { kind: "channel:chat", state: {} },
      auth: null,
      channelName: "chat",
      continuationToken: token,
      input: { message: "Alice: hello" },
    });
    const reader = handle.events.getReader();
    try {
      await nextTurn(reader);
      for (const message of input.followUps ?? []) {
        await runtime.dispatchContinuation({
          command: {
            delivery: createChannelDeliveryMetadata({
              channelKind: "channel:chat",
              channelName: "chat",
            }),
            kind: "send",
            payload: { message },
          },
          continuationToken: token,
        });
        await nextTurn(reader);
      }
    } finally {
      reader.releaseLock();
    }
  } finally {
    await runtime.dispose();
  }
}

describe("channel event delivery", () => {
  it("holds the model for a handler, and drains its waitUntil work at the end of each model call", async () => {
    const seen: string[] = [];
    let runs = 0;
    const channel = defineChannel<{ background: number }, { state: { background: number } }>({
      context: (state) => ({ state }),
      routes,
      state: { background: 0 },
      events: {
        async "turn.started"(_event, { channel }) {
          await platformCall();
          seen.push(`turn.started, after ${channel.state.background} background`);
        },
        "model.started"(_event, ctx) {
          const run = ++runs;
          seen.push(`model.started ${run}`);
          ctx.waitUntil(
            (async () => {
              await platformCall();
              ctx.channel.state.background += 1;
              seen.push(`background ${run}`);
            })(),
          );
        },
      },
    });
    const lookup = defineTool({
      description: "Look up the forecast.",
      inputSchema: z.object({}),
      execute: async () => {
        seen.push("tool");
        return { forecast: "sunny" };
      },
    });

    await converse({
      name: "channel-wait-until",
      channel,
      tools: { lookup },
      respond: ({ lastUserMessage, toolResults }) =>
        lastUserMessage === "Alice: hello" && toolResults.length === 0
          ? { toolCalls: [{ name: "lookup" }] }
          : "Sunny.",
      followUps: ["Alice: thanks"],
    });

    expect(seen).toEqual([
      "turn.started, after 0 background",
      "model.started 1",
      "tool",
      "background 1",
      "model.started 2",
      "background 2",
      "turn.started, after 2 background",
      "model.started 3",
      "background 3",
    ]);
  });

  it("drains a cancelled turn's waitUntil work before its checkpoint", async () => {
    const seen: string[] = [];
    const channel = defineChannel<{ marks: string[] }, { state: { marks: string[] } }>({
      context: (state) => ({ state }),
      routes,
      state: { marks: [] },
      events: {
        "turn.started"(event, ctx) {
          seen.push(`${event.data.turnId} started after [${ctx.channel.state.marks.join(", ")}]`);
          ctx.waitUntil(
            (async () => {
              await platformCall();
              ctx.channel.state.marks = [...ctx.channel.state.marks, event.data.turnId];
            })(),
          );
        },
      },
    });
    let admitted = 0;
    const stop = defineHook({
      events: {
        "delivery.admitted"(_event, ctx) {
          if (++admitted === 2) ctx.cancel();
        },
      },
    });

    await converse({
      name: "channel-wait-until-cancel",
      channel,
      hooks: { stop },
      followUps: ["Alice: never mind", "Alice: still there?"],
    });

    expect(seen).toEqual([
      "turn_0 started after []",
      "turn_1 started after [turn_0]",
      "turn_2 started after [turn_0, turn_1]",
    ]);
  });

  it("logs a failed waitUntil promise without failing the turn", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const settled: string[] = [];
    const channel = defineChannel({
      routes,
      events: {
        "turn.started"(_event, ctx) {
          ctx.waitUntil(Promise.reject(new Error("The status update was rate limited.")));
        },
        "turn.settled"(event) {
          settled.push(event.data.outcome);
        },
      },
    });

    await converse({ name: "channel-wait-until-failure", channel, followUps: ["Alice: thanks"] });

    expect(settled).toEqual(["completed", "completed"]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("a channel event handler's waitUntil work failed"),
      expect.objectContaining({ eventType: "turn.started" }),
    );
  });

  it("opens a fresh turn on the Workflow host when a channel deliver hook returns context-only on an idle session", async () => {
    const prompts: string[] = [];
    const settledTurns: string[] = [];
    const channel = defineChannel({
      deliver: async (payload) => {
        if (payload.message === "context-only-trigger") {
          return { context: ["Background alert: deployment succeeded."] };
        }
        return { message: payload.message };
      },
      events: {
        "turn.settled"(event) {
          settledTurns.push(event.data.turnId);
        },
      },
      routes,
    });

    await converse({
      channel,
      name: "channel-context-only-idle",
      respond: (call) => {
        prompts.push(JSON.stringify(call));
        return prompts.length === 1 ? "Initial reply." : "Acknowledged deployment alert.";
      },
      followUps: ["context-only-trigger"],
    });

    expect(settledTurns).toHaveLength(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Background alert: deployment succeeded.");
  });

  it("provides active eve context so defineState works inside a channel deliver hook", async () => {
    const deliveredCount = defineState("test/deliver-count", () => 0);
    const observedCounts: number[] = [];
    const channel = defineChannel({
      deliver: async (payload) => {
        deliveredCount.update((count) => count + 1);
        observedCounts.push(deliveredCount.get());
        return { message: payload.message };
      },
      routes,
    });
    const readCount = defineTool({
      description: "Read the delivery count.",
      inputSchema: z.object({}),
      execute: async () => ({ count: deliveredCount.get() }),
    });
    const toolOutputs: unknown[] = [];
    const readTurns = new Set<string | null>();

    await converse({
      channel,
      followUps: ["Alice: follow-up"],
      name: "channel-deliver-state-context",
      respond: ({ lastUserMessage, toolResults }) => {
        if (!readTurns.has(lastUserMessage)) {
          readTurns.add(lastUserMessage);
          return { toolCalls: [{ name: "readCount" }] };
        }
        toolOutputs.push(toolResults.at(-1)?.output);
        return "Done.";
      },
      tools: { readCount },
    });

    expect(observedCounts).toEqual([1, 2]);
    expect(toolOutputs).toEqual([{ count: 1 }, { count: 2 }]);
  });
});
