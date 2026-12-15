import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect } from "vitest";

import { conversationOf } from "#client/conversation.js";
import type { EveToolPart } from "#client/message-types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { textStreamResult, toolCallsStreamResult, usage } from "#testing/approval-resume.js";

export const ALICE: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user",
};

export const BOB: SessionAuthContext = { ...ALICE, principalId: "bob" };

export type EdgePrompt = LanguageModelV4CallOptions["prompt"];
export type EdgeStreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
export interface EdgeToolCall {
  readonly toolName: string;
  readonly input?: unknown;
  readonly toolCallId?: string;
}

export function gate<T = void>() {
  let open!: (value: T) => void;
  const wait = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

export const streamChunks = (chunks: readonly LanguageModelV4StreamPart[]): EdgeStreamResult => ({
  stream: simulateReadableStream({ chunks: [...chunks] }) as EdgeStreamResult["stream"],
});

export const heldStream = (
  before: readonly LanguageModelV4StreamPart[],
  release: Promise<void>,
  after: readonly LanguageModelV4StreamPart[],
  abortSignal?: AbortSignal,
): EdgeStreamResult => ({
  stream: new ReadableStream<LanguageModelV4StreamPart>({
    async start(controller) {
      for (const chunk of before) controller.enqueue(chunk);
      if (abortSignal === undefined) {
        await release;
      } else {
        if (abortSignal.aborted) {
          controller.error(abortSignal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        let onAbort!: () => void;
        const aborted = new Promise<"aborted">((resolve) => {
          onAbort = () => resolve("aborted");
          abortSignal.addEventListener("abort", onAbort, { once: true });
        });
        const winner = await Promise.race([release.then(() => "released" as const), aborted]);
        abortSignal.removeEventListener("abort", onAbort);
        if (winner === "aborted") {
          controller.error(abortSignal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
      }
      for (const chunk of after) controller.enqueue(chunk);
      controller.close();
    },
  }) as EdgeStreamResult["stream"],
});

export const finishChunk = (
  unified: "stop" | "tool-calls" | "content-filter",
): LanguageModelV4StreamPart => ({
  finishReason: { raw: undefined, unified },
  type: "finish",
  usage,
});

export const heldReply = (
  text: string,
  release: Promise<void>,
  before?: string,
  abortSignal?: AbortSignal,
) =>
  heldStream(
    [
      { type: "stream-start", warnings: [] },
      { id: "held", type: "text-start" },
      ...(before === undefined ? [] : [{ delta: before, id: "held", type: "text-delta" as const }]),
    ],
    release,
    [
      { delta: text, id: "held", type: "text-delta" },
      { id: "held", type: "text-end" },
      finishChunk("stop"),
    ],
    abortSignal,
  );

export function scriptedEdgeModel(
  script: (
    prompt: {
      readonly results: readonly {
        readonly output: unknown;
        readonly toolCallId: string;
        readonly toolName: string;
      }[];
      readonly said: (words: string) => boolean;
      readonly users: number;
    },
    raw: EdgePrompt,
    abortSignal?: AbortSignal,
  ) => EdgeStreamResult | readonly EdgeToolCall[] | string,
): LanguageModel {
  let count = 0;
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ abortSignal, prompt }) => {
        const users = prompt.filter((m) => m.role === "user");
        const lastUser = users.at(-1);
        const lastIdx = lastUser === undefined ? -1 : prompt.lastIndexOf(lastUser);
        const text = JSON.stringify(lastUser?.content ?? "");
        const results = prompt
          .slice(lastIdx + 1)
          .flatMap((m) =>
            m.role === "tool"
              ? m.content.flatMap((p) =>
                  p.type === "tool-result"
                    ? [{ output: p.output, toolCallId: p.toolCallId, toolName: p.toolName }]
                    : [],
                )
              : [],
          );
        const next = script(
          { results, said: (w) => text.includes(w), users: users.length },
          prompt,
          abortSignal,
        );
        if (typeof next === "string") return textStreamResult(next);
        if (Array.isArray(next)) {
          return toolCallsStreamResult(
            next.map((c: EdgeToolCall) => ({
              input: JSON.stringify(c.input ?? {}),
              toolCallId: c.toolCallId ?? `call_${count++}`,
              toolName: c.toolName,
            })),
          );
        }
        return next as EdgeStreamResult;
      },
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
}

export const ofType = <T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
) =>
  events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);

export const settlements = (events: readonly SessionStreamEvent[]) =>
  ofType(events, "call.settled").map((event) => `${event.data.callId}:${event.data.outcome}`);

export const turnOutcomes = (events: readonly SessionStreamEvent[]) =>
  ofType(events, "turn.settled").map((event) => `${event.data.turnId}:${event.data.outcome}`);

export function expectReadersAgree(events: readonly SessionStreamEvent[]) {
  const { view } = viewOfEvents(events);
  const settledTurns = new Set(
    Object.values(view.turns).flatMap((t) => (t.status === "settled" ? [t.turnId] : [])),
  );
  const turnOfRun = (id: string) => {
    const owner = view.runs[id]?.owner;
    return owner !== undefined && "turnId" in owner ? owner.turnId : undefined;
  };
  for (const r of Object.values(view.runs)) {
    const tid = turnOfRun(r.runId);
    if (tid !== undefined && settledTurns.has(tid)) {
      expect(r.status, `run ${r.runId} of settled ${tid}`).toBe("settled");
    }
  }
  for (const c of Object.values(view.calls)) {
    const tid = "runId" in c.owner ? turnOfRun(c.owner.runId) : undefined;
    if (tid !== undefined && settledTurns.has(tid)) {
      expect(c.status, `call ${c.callId} of settled ${tid}`).toBe("settled");
    }
  }
  if (view.session.status === "ended") {
    for (const i of Object.values(view.interactions)) {
      expect(i.status, `interaction ${i.interactionId}`).toBe("settled");
    }
  }
  const conv = conversationOf(events);
  expect(conversationOf(events.flatMap((e) => [e, e])).messages).toEqual(conv.messages);
  for (const msg of conv.messages) {
    if (msg.metadata?.turnId === undefined || !settledTurns.has(msg.metadata.turnId)) continue;
    for (const part of msg.parts.filter((p): p is EveToolPart => p.type === "tool")) {
      expect(
        ["completed", "failed", "rejected", "cancelled"],
        `client part ${part.callId}`,
      ).toContain(part.state);
    }
  }
}
