import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resumeRoutedHook, sessionLineStore } from "#execution/hosts.js";
import { createCompiledTestRuntime as createLocalRuntime } from "#testing/session-host/compiled-session.js";
import { attemptIdempotencyKey, type InstrumentationEvent } from "#instrumentation/lifecycle.js";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
} from "#instrumentation/providers.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineInstrumentation } from "#public/instrumentation/index.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { ALICE } from "#testing/core-session.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const REGISTRY_KEY = Symbol.for("eve.harness-instrumentation-providers");
const RUNTIME_KEY = Symbol.for("eve.instrumentation-runtime");
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
  delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
});

const HEARD_TYPES = [
  "session.started",
  "session.ended",
  "turn.started",
  "turn.settled",
  "call.requested",
  "call.settled",
  "interaction.opened",
  "interaction.settled",
  "model.started",
  "model.retried",
  "model.settled",
] as const;

function expectInstrumentationPairs(
  events: readonly SessionStreamEvent[],
  all: readonly InstrumentationEvent[],
  sessionId: string,
) {
  const heard = all.filter(
    (e) =>
      ("sessionId" in e ? e.sessionId : "scope" in e ? e.scope.sessionId : undefined) === sessionId,
  );
  const count = (type: string) => {
    const counts = new Map<string, number>();
    for (const e of heard) {
      if (e.type !== type) continue;
      const key = (e as { idempotencyKey?: string }).idempotencyKey ?? "";
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  for (const [begin, end] of [
    ["turn.started", "turn.settled"],
    ["call.requested", "call.settled"],
    ["interaction.opened", "interaction.settled"],
  ] as const) {
    const [begun, ended] = [count(begin), count(end)];
    for (const [key, n] of begun) expect(n, `${begin} ${key}`).toBe(1);
    for (const [key, n] of ended) {
      expect(n, `${end} ${key}`).toBe(1);
      expect(begun.has(key), `${end} ${key} without ${begin}`).toBe(true);
    }
  }
  const streamed = (type: string) => events.filter((e) => e.type === type).length;
  for (const type of ["turn.settled", "call.settled", "session.started", "session.ended"]) {
    expect(
      heard.filter((e) => e.type === type),
      type,
    ).toHaveLength(streamed(type));
  }
  const attemptEnds = new Map<string, number>();
  for (const e of heard) {
    if (e.type === "model.settled" || e.type === "model.retried") {
      const key = attemptIdempotencyKey(e.scope);
      attemptEnds.set(key, (attemptEnds.get(key) ?? 0) + 1);
    }
  }
  for (const [id, n] of attemptEnds) expect(n, id).toBe(1);
  const settledTurns = new Set(
    events.flatMap((e) => (e.type === "turn.settled" ? [e.data.turnId] : [])),
  );
  for (const e of heard) {
    if (
      e.type === "model.started" &&
      e.scope.turnId !== undefined &&
      settledTurns.has(e.scope.turnId)
    ) {
      expect(attemptEnds.has(attemptIdempotencyKey(e.scope))).toBe(true);
    }
  }
}

describe("instrumentation lifecycle event pairs", () => {
  it("emits balanced start/settle pairs across model retry, approval, and cancelled turns", async () => {
    const agentName = "instrumentation-lifecycle-pairs";
    const heard: InstrumentationEvent[] = [];
    await registerInstrumentationProvider({
      agentName,
      slot: "capture",
      value: defineInstrumentation({
        events: Object.fromEntries(
          HEARD_TYPES.map((type) => [type, (e: InstrumentationEvent) => void heard.push(e)]),
        ),
      }),
    });
    finalizeInstrumentationProviders({ serviceName: agentName });

    let attempts = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          if (JSON.stringify(prompt.at(-1)?.content ?? "").includes("Cancel me")) {
            return toolCallsStreamResult([
              { input: "{}", toolCallId: "call_cancel", toolName: "deploy" },
            ]);
          }
          if (prompt.some((m) => m.role === "tool")) return textStreamResult("Deployed.");
          if (++attempts === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: "stream-start", warnings: [] },
                  {
                    error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
                    type: "error",
                  },
                ],
              }) as Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"],
            };
          }
          return toolCallsStreamResult([
            { input: "{}", toolCallId: "call_deploy", toolName: "deploy" },
          ]);
        },
        modelId: "scripted",
        provider: "eve-test",
      }),
    );

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: agentName,
      },
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Run deploy.",
          execute: async () => ({ deployed: true }),
          inputSchema: z.object({}).passthrough(),
        }),
      },
    });
    const continuationToken = `http:${agentName}`;
    const events: SessionStreamEvent[] = [];
    const sessionId = await runtime.run(async () => {
      const local = createLocalRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const { sessionId: runId } = await local.startEntry({
        input: { message: "Deploy it." },
        kind: "initial",
        serializedContext: {
          ...buildSerializedContext({ auth: { ...ALICE }, channelKind: "http", continuationToken }),
          "eve.capabilities": { requestInput: true },
        },
      });
      const commandInbox = sessionInboxHookToken(sessionCommandHookToken(runId));
      const stream = captureTurnEvents({
        cancel: () => local.dispose(),
        readable: sessionLineStore(runId).readable(runId),
      });
      try {
        events.push(...(await stream.nextTurn()));
        const approval = events.find(
          (e) => e.type === "interaction.opened" && e.data.request.kind === "approval",
        );
        await resumeRoutedHook(commandInbox, {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: {
            answers: [
              {
                interactionId:
                  approval?.type === "interaction.opened" ? approval.data.interactionId : "",
                optionId: "approve",
              },
            ],
          },
        });
        events.push(...(await stream.nextTurn()));
        await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Cancel me." },
        });
        events.push(...(await stream.nextTurn()));
        await resumeRoutedHook(commandInbox, {
          auth: ALICE,
          deliveryId: "control_0",
          kind: "cancel",
        });
        events.push(...(await stream.nextTurn()));
        await vi.waitFor(() => expectInstrumentationPairs(events, heard, runId));
      } finally {
        stream.dispose();
        const beforeCleanup = heard.length;
        await local.dispose().catch(() => {});
        heard.splice(beforeCleanup);
      }
      return runId;
    });

    expectInstrumentationPairs(events, heard, sessionId);
    expect(heard.some((e) => e.type === "model.retried")).toBe(true);
    expect(heard.filter((e) => e.type === "turn.settled")).toHaveLength(2);
  });
});
