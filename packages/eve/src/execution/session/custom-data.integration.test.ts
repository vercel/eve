// @linux-only: in-process session host; compiled from memory
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelAddress } from "#channel/channel-address.js";
import { createSession } from "#channel/session.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import { conversationOf } from "#client/conversation.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { createTestInProcessRuntime } from "#internal/testing/in-process-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallsStreamResult } from "#internal/testing/approval-resume.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import {
  emptySessionView,
  foldEvents,
  latestData,
  sessionData,
  turnData,
} from "#protocol/session-projection/public-view.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineHook } from "#public/definitions/hook.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineTool } from "#tools/definition.js";

async function readAllEvents(
  stream: ReadableStream<SessionStreamEvent>,
): Promise<SessionStreamEvent[]> {
  const reader = stream.getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
  }
  return events;
}

async function checkViolations(stream: ReadableStream<unknown>): Promise<Violation[]> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const found: Violation[] = [];
  let position = 0;
  for await (const record of stream) {
    if (!isStoredLine(record)) throw new Error(`Line ${position} is not a stored line.`);
    found.push(...checker.check(record, position++));
  }
  return found;
}

describe("custom data events integration", () => {
  it("streams custom data from hooks, tools, and server Session.emitData without triggering wildcard hooks", async () => {
    const wildcardSeen: string[] = [];
    let callCount = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          callCount += 1;
          if (callCount === 1) {
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ topic: "billing" }),
                toolCallId: "call_1",
                toolName: "investigate",
              },
            ]);
          }
          return textStreamResult("Investigation complete.");
        },
      }),
    );

    const investigate = defineTool({
      description: "Investigate a topic",
      inputSchema: z.object({ topic: z.string() }),
      async execute({ topic }, ctx) {
        ctx.emitData("investigation-status", { phase: "scanning", topic }, { transient: true });
        ctx.emitData("preamble", { text: `Checking ${topic}...` }, { id: "p1" });
        ctx.emitData("preamble", { text: `Verified ${topic}.` }, { id: "p1" });
        return { ok: true };
      },
    });

    const titleHook = defineHook({
      events: {
        "delivery.consumed": (_event, ctx) => {
          ctx.emitData("session-title", { title: "Hook title" }, { id: "current" });
        },
        "*": (event) => {
          wildcardSeen.push(event.type);
        },
      },
    });

    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "custom-data-agent",
      },
      modules: [
        {
          loadNamespace: async () => ({ default: investigate }),
          logicalPath: "tools/investigate.ts",
        },
        { loadNamespace: async () => ({ default: titleHook }), logicalPath: "hooks/title.ts" },
      ],
    });

    await test.run(async () => {
      const runtime = createTestInProcessRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const channelAddress = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: "custom-data-session",
          runtime,
        });

        const delivery = await channelAddress.send("Check billing", { auth: null });
        await delivery.result();

        const initialEvents = await readAllEvents(
          await runtime.getEventStream(delivery.sessionId, { follow: false }),
        );
        expect(latestData(foldEvents(emptySessionView(), initialEvents), "session-title")).toEqual({
          title: "Hook title",
        });

        const session = createSession(delivery.sessionId, runtime, {
          channelKind: "http",
          channelName: "http",
        });

        await session.emitData(
          "session-title",
          { title: "Updated server title" },
          { id: "current" },
        );

        let events: SessionStreamEvent[] = [];
        await vi.waitFor(async () => {
          events = await readAllEvents(
            await runtime.getEventStream(delivery.sessionId, { follow: false }),
          );
          expect(latestData(foldEvents(emptySessionView(), events), "session-title")).toEqual({
            title: "Updated server title",
          });
        });
        const streamViolations = await checkViolations(
          await runtime.getLineStream(delivery.sessionId, { follow: false }),
        );
        expect(streamViolations).toEqual([]);

        expect(wildcardSeen).not.toContain("data.emitted");
        expect(wildcardSeen).not.toContain("data.progress");

        const view = foldEvents(emptySessionView(), events);
        expect(latestData(view, "session-title")).toEqual({ title: "Updated server title" });
        expect(sessionData(view, "session-title")).toHaveLength(1);
        expect(sessionData(view, "investigation-status")).toEqual([]);

        expect(callCount).toBe(2);
        const turnStarted = events.find((event) => event.type === "turn.started");
        expect(turnStarted).toBeDefined();
        const turnId = (turnStarted!.data as { readonly turnId: string }).turnId;
        expect(
          events.filter((e) => e.type === "data.emitted" || e.type === "data.progress"),
        ).toEqual(expect.arrayContaining([expect.objectContaining({ type: "data.progress" })]));
        expect(turnData(view, turnId, "preamble")).toMatchObject([
          { id: "p1", kind: "preamble", turnId, value: { text: "Verified billing." } },
        ]);

        const conversation = conversationOf(events);
        const assistantParts = conversation.messages
          .filter((message) => message.role === "assistant")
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

        const progressEvents = events.filter((event) => event.type === "data.progress");
        expect(progressEvents).toHaveLength(1);
        expect(progressEvents[0]).toMatchObject({
          type: "data.progress",
          scope: { turnId },
          data: {
            kind: "investigation-status",
            value: { phase: "scanning", topic: "billing" },
          },
        });

        await session.end();
        await expect(session.emitData("session-title", { title: "Late" })).rejects.toBeInstanceOf(
          SessionNotActiveError,
        );
      } finally {
        await runtime.dispose();
      }
    });
  });
});
