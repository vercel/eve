import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarnessModelMessage } from "#harness/messages.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import {
  finishChunk,
  streamChunks,
  textStreamResult,
  toolCallStreamResult,
} from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const reply = () => textStreamResult("Here is your summary.");
const reasonedReply = () =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    { id: "r", type: "reasoning-start" },
    { delta: "Alice wants this week's numbers.", id: "r", type: "reasoning-delta" },
    { id: "r", type: "reasoning-end" },
    { id: "t", type: "text-start" },
    { delta: "Here is your summary.", id: "t", type: "text-delta" },
    { id: "t", type: "text-end" },
    finishChunk("stop"),
  ]);
const empty = () => streamChunks([{ type: "stream-start", warnings: [] }]);
const lookupCall = () =>
  toolCallStreamResult({ input: "{}", toolCallId: "lookup-1", toolName: "lookup" });

const unavailable = () =>
  Object.assign(new Error("Stream write failed: HTTP 503"), { statusCode: 503 });

async function runDeadStep(options: {
  readonly doStream: MockLanguageModelV4["doStream"];
  readonly diesAt: (event: SessionEvent) => boolean;
  readonly agent?: Parameters<typeof createBareStepRunner>[0]["agent"];
  readonly cause?: () => unknown;
  readonly history?: HarnessModelMessage[];
  readonly onDeath?: () => void;
  readonly steeringSignal?: AbortSignal;
}) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let dead: SessionStreamWriteError | undefined;
  let writesAfterDeath = 0;
  const step = createBareStepRunner({
    agent: options.agent ?? { model: { id: "m" } },
    handleEvent: eachEvent(async (event) => {
      if (dead !== undefined) {
        writesAfterDeath += 1;
        throw new SessionStreamWriteError(dead.cause);
      }
      if (options.diesAt(event)) {
        options.onDeath?.();
        dead = new SessionStreamWriteError((options.cause ?? unavailable)());
        throw dead;
      }
    }),
    resolveModel: async () => new MockLanguageModelV4({ doStream: options.doStream }),
    steeringSignal: options.steeringSignal,
    tools: new Map([
      [
        "lookup",
        {
          description: "Looks up Alice's weekly report.",
          execute: async () => "The weekly summary.",
          inputSchema: jsonSchema({ type: "object" }),
          name: "lookup",
        },
      ],
    ]),
  });
  const outcome = await step(
    {
      compaction: {},
      continuationToken: "http:dead-stream",
      history: options.history ?? [],
      sessionId: "dead-stream",
    },
    { message: "Alice asks for her weekly summary." },
  ).then(
    () => ({ rejected: undefined }),
    (error: unknown) => ({ rejected: error }),
  );
  return { dead, rejected: outcome.rejected, writesAfterDeath };
}

describe("a session stream that dies during a model step", () => {
  it("rethrows when a model call's first content write fails, without retrying it", async () => {
    const doStream = vi.fn(async () => reply());
    const run = await runDeadStep({
      diesAt: (event) => event.type.startsWith("content."),
      doStream,
    });

    expect(run.rejected).toBe(run.dead);
    expect(doStream).toHaveBeenCalledOnce();
    expect(run.writesAfterDeath).toBe(0);
  });

  it("rethrows when the recovery call after an empty response can't write", async () => {
    let calls = 0;
    const doStream = vi.fn(async () => (++calls === 1 ? empty() : reply()));
    const run = await runDeadStep({
      diesAt: (event) => event.type.startsWith("content."),
      doStream,
    });

    expect(run.rejected).toBe(run.dead);
    expect(doStream).toHaveBeenCalledTimes(2);
    expect(run.writesAfterDeath).toBe(0);
  });

  it("rethrows a dead stream even when steering cuts the call during the write", async () => {
    const steering = new AbortController();
    const doStream = vi.fn(async () => reasonedReply());
    const run = await runDeadStep({
      diesAt: (event) => event.type.startsWith("content."),
      doStream,
      onDeath: () => steering.abort(),
      steeringSignal: steering.signal,
    });

    expect(run.rejected).toBe(run.dead);
    expect(doStream).toHaveBeenCalledOnce();
    expect(run.writesAfterDeath).toBe(0);
  });

  it("rethrows an aborted write as is, not as a stalled model stream", async () => {
    const doStream = vi.fn(async () => reply());
    const run = await runDeadStep({
      cause: () => new DOMException("The write was aborted.", "AbortError"),
      diesAt: (event) => event.type.startsWith("content."),
      doStream,
    });

    expect(run.rejected).toBe(run.dead);
    expect(run.rejected).toMatchObject({ name: "AbortError" });
    expect(doStream).toHaveBeenCalledOnce();
    expect(run.writesAfterDeath).toBe(0);
  });

  it("rethrows when the attempt's start can't write, without retrying it", async () => {
    const doStream = vi.fn(async () => reply());
    const run = await runDeadStep({ diesAt: (event) => event.type === "model.started", doStream });

    expect(run.rejected).toBe(run.dead);
    expect(doStream).not.toHaveBeenCalled();
    expect(run.writesAfterDeath).toBe(0);
  });

  it.each(["call.started", "call.settled"])(
    "rethrows when an inline call's %s can't write, without settling it again",
    async (diesAt) => {
      const doStream = vi.fn(async () => lookupCall());
      const run = await runDeadStep({ diesAt: (event) => event.type === diesAt, doStream });

      expect(run.rejected).toBe(run.dead);
      expect(doStream).toHaveBeenCalledOnce();
      expect(run.writesAfterDeath).toBe(0);
    },
  );

  it("rethrows when a compaction's start can't write, without failing the compaction", async () => {
    const doStream = vi.fn(async () => reply());
    const run = await runDeadStep({
      agent: {
        compactionModel: { id: "compaction-model" },
        model: { contextWindowTokens: 2_000, id: "m" },
        thresholdPercent: 1,
      },
      diesAt: (event) => event.type === "context.started",
      doStream,
      history: [
        { content: "Alice's weekly notes. ".repeat(2_000), kind: "user", role: "user" },
        { content: "Noted.", role: "assistant" },
      ],
    });

    expect(run.rejected).toBe(run.dead);
    expect(doStream).not.toHaveBeenCalled();
    expect(run.writesAfterDeath).toBe(0);
  });
});
