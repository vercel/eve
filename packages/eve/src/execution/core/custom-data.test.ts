import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { conversationOf } from "#client/conversation.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { SessionIdKey } from "#context/keys.js";
import { contextStorage } from "#context/container.js";
import { hookLayer, runHookLayer } from "#compiler/stack/hooks.js";
import { ContextContainer } from "#context/container.js";
import { HandleEventKey, SessionKey } from "#context/keys.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import { data, emptySessionView, foldEvents } from "#protocol/session-projection/public-view.js";
import { coreTestSession, ofType } from "#testing/core-session.js";
import { defineTool } from "#tools/definition.js";

function sessionContext(sessionId: string, withTurn = true) {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
    turn: withTurn ? { id: "turn_0", sequence: 0 } : (undefined as never),
  });
  return ctx;
}

describe("core tool ctx.emitData over coreTestSession and createToolExecuteWithAuth", () => {
  it("streams tool ctx.emitData without triggering wildcard observers and projects data parts", async () => {
    const wildcardLayer = hookLayer({
      events: {
        "*"() {},
      },
      logicalPath: "hooks/wildcard.ts",
      slug: "wildcard",
      sourceId: "hook:wildcard",
      sourceKind: "module",
    });
    const investigate = defineTool({
      description: "Investigate a topic",
      inputSchema: z.object({ topic: z.string() }),
      async execute({ topic }, ctx) {
        ctx.emitData("preamble", { text: `Checking ${topic}...` }, { id: "p1" });
        ctx.emitData("preamble", { text: `Verified ${topic}.` }, { id: "p1" });
        return { ok: true };
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        tools: { investigate },
      },
      sessionId: "core-custom-data-tool",
      steps: [
        { toolCall: { id: "call_1", input: { topic: "billing" }, name: "investigate" } },
        "Investigation complete.",
      ],
    });

    const done = await session.send("Check billing");
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("Investigation complete.");

    const events = await session.readEvents();
    const view = foldEvents(emptySessionView(), events);
    const tablesView = viewOfEvents(events).view;
    const hookCtx = sessionContext("core-custom-data-tool");
    hookCtx.set(SessionIdKey, "core-custom-data-tool");
    enterSessionProjection(hookCtx, undefined);
    const matchedTypes: string[] = [];
    const seen = new Set<string>();
    const spyLayer = hookLayer({
      events: {
        "*": (event) => {
          seen.add(event.type);
          matchedTypes.push(event.type);
        },
      },
      logicalPath: "hooks/wildcard.ts",
      slug: "wildcard",
      sourceId: "hooks/wildcard.ts",
      sourceKind: "module",
    });
    void wildcardLayer;
    await contextStorage.run(hookCtx, () =>
      runHookLayer(spyLayer, {
        agent: { name: "test", nodeId: "root" },
        auth: null,
        base: {
          channel: { id: "ch", kind: "direct" } as never,
          getSandbox: (() => {
            throw new Error("no sandbox");
          }) as never,
          getToken: (async () => undefined) as never,
          requireAuth: (async () => {
            throw new Error("no auth");
          }) as never,
          session: { auth: { current: null, initiator: null }, id: "core-custom-data-tool" },
          to: () => {
            throw new Error("no channel");
          },
        } as never,
        channelKind: "direct",
        channelName: "direct",
        ctx: hookCtx,
        onEmitData: () => {},
        written: events.map((event, index) => ({
          event,
          position: { index, line: 0 },
          progress: false,
          view: tablesView,
        })),
      }),
    );
    expect(ofType(events, "data.emitted")).toHaveLength(2);
    expect(matchedTypes).toContain("call.settled");
    expect(matchedTypes).not.toContain("data.emitted");
    const turnId = ofType(events, "turn.started")[0]!.data.turnId;
    expect(data(view, { kind: "preamble", turnId })).toMatchObject([
      { id: "p1", kind: "preamble", turnId, value: { text: "Verified billing." } },
    ]);

    const assistantParts = conversationOf(events)
      .messages.filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts);
    expect(assistantParts.filter((part) => part.type === "data")).toEqual([
      {
        id: "p1",
        kind: "preamble",
        stepIndex: 0,
        type: "data",
        value: { text: "Verified billing." },
      },
    ]);
  });

  it("flushes tool ctx.emitData writes before execute resolves and propagates write errors", async () => {
    const order: string[] = [];
    const deferred = Promise.withResolvers<void>();

    const execute = createToolExecuteWithAuth({
      scope: "emitter",
      execute: async (_input: Record<string, never>, ctx) => {
        ctx.emitData("progress", { pct: 50 });
        order.push("execute-returning");
        return "done";
      },
    });

    const flushCtx = sessionContext("session_flush");
    flushCtx.setVirtualContext(HandleEventKey, async () => {
      await deferred.promise;
      order.push("flushed");
    });

    const runPromise = execute(
      {},
      {
        abortSignal: new AbortController().signal,
        ctx: flushCtx,
        messages: [],
        toolCallId: "call_1",
      },
    ) as Promise<string>;

    let resolved = false;
    void runPromise.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["execute-returning"]);
    expect(resolved).toBe(false);

    deferred.resolve();
    await expect(runPromise).resolves.toBe("done");
    expect(order).toEqual(["execute-returning", "flushed"]);

    const failCtx = sessionContext("session_write_fail");
    failCtx.setVirtualContext(HandleEventKey, async () => {
      throw new Error("stream write failed");
    });
    await expect(
      execute(
        {},
        {
          abortSignal: new AbortController().signal,
          ctx: failCtx,
          messages: [],
          toolCallId: "call_2",
        },
      ),
    ).rejects.toThrow("stream write failed");

    const settledWrite = vi.fn();
    const throwingTool = createToolExecuteWithAuth({
      scope: "emitter-throws",
      execute: async (_input: Record<string, never>, ctx) => {
        ctx.emitData("progress", { pct: 10 });
        throw new Error("tool boom");
      },
    });
    const toolThrowsCtx = sessionContext("session_tool_throws");
    toolThrowsCtx.setVirtualContext(HandleEventKey, async () => {
      settledWrite();
      throw new Error("secondary write failure");
    });
    await expect(
      throwingTool(
        {},
        {
          abortSignal: new AbortController().signal,
          ctx: toolThrowsCtx,
          messages: [],
          toolCallId: "call_3",
        },
      ),
    ).rejects.toThrow("tool boom");
    expect(settledWrite).toHaveBeenCalledTimes(1);
  });

  it("supports streaming AsyncIterable tools calling ctx.emitData and rejects turn scope without an active turn", async () => {
    const emitted: unknown[] = [];
    const streamingExecute = createToolExecuteWithAuth({
      scope: "streaming-emitter",
      async *execute(_input: Record<string, never>, ctx) {
        ctx.emitData("progress", { step: 1 });
        yield "chunk-1";
        ctx.emitData("progress", { step: 2 });
        yield "chunk-2";
      },
    });
    const streamCtx = sessionContext("session_streaming");
    streamCtx.setVirtualContext(HandleEventKey, async (publication) => {
      emitted.push(publication);
    });
    const iterable = streamingExecute(
      {},
      {
        abortSignal: new AbortController().signal,
        ctx: streamCtx,
        messages: [],
        toolCallId: "call_stream",
      },
    ) as AsyncIterable<string>;
    const chunks: string[] = [];
    for await (const chunk of iterable) chunks.push(chunk);
    expect(chunks).toEqual(["chunk-1", "chunk-2"]);
    expect(emitted).toHaveLength(2);

    const toolExecute = createToolExecuteWithAuth({
      scope: "turn-scoped",
      execute: (_input: Record<string, never>, ctx) => {
        ctx.emitData("status", "ok", { scope: "turn" });
        return "ok";
      },
    });
    await expect(
      toolExecute(
        {},
        {
          abortSignal: new AbortController().signal,
          ctx: sessionContext("session_no_turn", false),
          messages: [],
          toolCallId: "call_no_turn",
        },
      ),
    ).rejects.toThrow(/scope: "turn".*no turn is active/i);
  });
});
