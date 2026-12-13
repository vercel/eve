import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createLocalRuntime, type LocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";

async function consumedTexts(runtime: LocalRuntime, sessionId: string): Promise<string[]> {
  const texts: string[] = [];
  for await (const event of await runtime.getEventStream(sessionId, { follow: false })) {
    if (event.type !== "delivery.consumed") continue;
    texts.push(event.data.parts.map((part) => (part.kind === "text" ? part.text : "")).join(""));
  }
  return texts;
}

async function localRuntimeWithNotesChannel(deliver: "label" | "skip") {
  const seen: {
    readonly auth: unknown;
    readonly author: string;
    readonly message: string;
  }[] = [];
  const channel = defineChannel<{ author: string }, { state: { author: string } }>({
    deliver(payload, ctx) {
      if (deliver === "skip") return {};
      seen.push({
        auth: ctx.session.auth.current,
        author: ctx.state.author,
        message: payload.message as string,
      });
      return { ...payload, message: `${ctx.state.author}: ${payload.message}` };
    },
    routes: [POST("/notes", async () => Response.json({ ok: true }))],
    state: { author: "" },
  });
  const graph = await buildAgentGraph({
    root: {
      channels: { notes: channel },
      instructions: "test agent\n",
      model: markMockModel(createScriptedModel(["Acknowledged."]).model),
      name: `local-channel-delivery-${deliver}`,
      sandbox: JustBashSandbox.environment(),
    },
  });
  const adapter = graph.root.channels.find((entry) => entry.name === "notes")?.adapter;
  if (adapter === undefined) throw new Error("The notes channel adapter was not compiled.");
  return { adapter, runtime: createLocalRuntime({ agent: fromAgentGraph(graph) }), seen };
}

async function localRuntimeWithCounterChannel() {
  const seen: number[] = [];
  const canonical: number[] = [];
  const channel = defineChannel<{ count: number }, { state: { count: number } }>({
    deliver(payload, ctx) {
      const before = ctx.state.count;
      seen.push(before);
      ctx.state.count = before + 1;
      return { ...payload, message: `count=${before}` };
    },
    events: {
      "delivery.consumed"(_event, ctx) {
        canonical.push(ctx.channel.state.count);
      },
    },
    routes: [POST("/counter", async () => Response.json({ ok: true }))],
    state: { count: 0 },
  });
  const graph = await buildAgentGraph({
    root: {
      channels: { counter: channel },
      instructions: "test agent\n",
      model: markMockModel(createScriptedModel(["Acknowledged."]).model),
      name: "local-channel-counter",
      sandbox: JustBashSandbox.environment(),
    },
  });
  const adapter = graph.root.channels.find((entry) => entry.name === "counter")?.adapter;
  if (adapter === undefined) throw new Error("The counter channel adapter was not compiled.");
  return {
    adapter,
    canonical,
    runtime: createLocalRuntime({ agent: fromAgentGraph(graph) }),
    seen,
  };
}

describe("local channel delivery", () => {
  it("runs adapter.deliver for an initial channel send and a follow-up, consuming state-labelled text", async () => {
    const { adapter, runtime, seen } = await localRuntimeWithNotesChannel("label");
    try {
      const address = createChannelAddress<{ author: string }>({
        adapter,
        channelName: "notes",
        continuationToken: "notes-delivery",
        runtime,
      });
      const initial = await address.send("Please acknowledge the meeting notes.", {
        auth: null,
        state: { author: "Alice" },
      });
      await initial.result();
      const followUp = await address.send("Please send the meeting recap.", { auth: null });
      await followUp.result();

      expect(seen).toEqual([
        { auth: null, author: "Alice", message: "Please acknowledge the meeting notes." },
        { auth: null, author: "Alice", message: "Please send the meeting recap." },
      ]);
      expect(await consumedTexts(runtime, initial.sessionId)).toEqual([
        "Alice: Please acknowledge the meeting notes.",
        "Alice: Please send the meeting recap.",
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("persists adapter ctx.state mutations so the next delivery and canonical ctx agree", async () => {
    const { adapter, canonical, runtime, seen } = await localRuntimeWithCounterChannel();
    try {
      const address = createChannelAddress({
        adapter,
        channelName: "counter",
        continuationToken: "counter-state",
        runtime,
      });
      const initial = await address.send("first", { auth: null });
      await initial.result();
      const followUp = await address.send("second", { auth: null });
      await followUp.result();

      expect(seen).toEqual([0, 1]);
      expect(canonical).toEqual([1, 2]);
      expect(await consumedTexts(runtime, initial.sessionId)).toEqual(["count=0", "count=1"]);
    } finally {
      await runtime.dispose();
    }
  });

  it("skips a delivery the channel's deliver hook returns nothing for", async () => {
    const { adapter, runtime } = await localRuntimeWithNotesChannel("skip");
    try {
      const address = createChannelAddress<{ author: string }>({
        adapter,
        channelName: "notes",
        continuationToken: "notes-skip",
        runtime,
      });
      const sent = await address.send("Please acknowledge the meeting notes.", {
        auth: null,
        state: { author: "Alice" },
      });
      expect(await sent.result()).toMatchObject({
        deliveryId: sent.deliveryId,
        outcome: "ignored",
        sessionId: sent.sessionId,
      });
      const followUp = await address.send("Please send the meeting recap.", { auth: null });
      expect(followUp.sessionId).toBe(sent.sessionId);
      expect(await followUp.result()).toMatchObject({
        deliveryId: followUp.deliveryId,
        outcome: "ignored",
        sessionId: sent.sessionId,
      });
      expect(await consumedTexts(runtime, sent.sessionId)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});
