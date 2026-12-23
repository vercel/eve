import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { defineHook, type HookContext, type HookDefinition } from "#definitions/authoring/hook.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { RuntimeSessionHandle } from "#hosts/runtime/types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { textStreamResult } from "#testing/scripted-model.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};
const BOB = { ...ALICE, principalId: "bob" };

function lastUserText(prompt: LanguageModelV4Prompt): string {
  for (const message of [...prompt].reverse()) {
    if (message.role !== "user") continue;
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

async function until(log: readonly string[], entry: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (log.filter((value) => value === entry).length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count}× "${entry}". Log: ${log.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createEventStream(events: AsyncIterable<SessionStreamEvent>) {
  const iterator = events[Symbol.asyncIterator]();
  const nextUntil = async (matches: (event: SessionStreamEvent) => boolean) => {
    const collected: SessionStreamEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      collected.push(next.value);
      if (matches(next.value)) return collected;
    }
    throw new Error("Session stream closed before expected event.");
  };
  return {
    dispose: () => {
      void iterator.return?.();
    },
    nextUntil,
  };
}

async function runSession(input: {
  readonly name: string;
  readonly hooks: Readonly<Record<string, HookDefinition>>;
  readonly firstCall?: Promise<void>;
  readonly drive: (session: {
    readonly log: string[];
    readonly session: RuntimeSessionHandle;
    readonly stream: ReturnType<typeof createEventStream>;
  }) => Promise<void>;
}): Promise<{ readonly log: string[]; readonly inputs: string[]; readonly prompts: string[] }> {
  const log: string[] = [];
  const inputs: string[] = [];
  const prompts: string[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        inputs.push(lastUserText(prompt));
        prompts.push(JSON.stringify(prompt));
        if (inputs.length === 1) await input.firstCall;
        return textStreamResult("Done.");
      },
      modelId: "scripted-model",
      provider: "eve-test",
    }),
  );
  const observe = defineHook({
    events: {
      "delivery.admitted": (event) => {
        log.push(`admitted:${JSON.stringify(event.data.source ?? null)}`);
        log.push(`principal:${event.data.principal?.id ?? "none"}`);
      },
      "turn.settled": (event) => {
        log.push(`turn:${event.data.outcome}`);
      },
    },
  });
  const agent = createAgent({
    defaultTools: false,
    hooks: { observe, ...input.hooks },
    model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
    name: input.name,
  });
  try {
    const session = agent.session(`http:${input.name}`);
    const stream = createEventStream(session.stream());
    try {
      await session.send("Alice asks for the report.", { auth: ALICE });
      await input.drive({
        log,
        session,
        stream,
      });
    } finally {
      stream.dispose();
    }
  } finally {
    await agent.close();
  }
  return { inputs, log, prompts };
}

describe("hook ctx.continue()", () => {
  it("starts the next turn after a completed turn, as a delivery from the hook", async () => {
    let settled = 0;
    const results: unknown[] = [];
    const { inputs, log, prompts } = await runSession({
      drive: async ({ log }) => {
        await until(log, "turn:completed", 3);
      },
      hooks: {
        "until-done": defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              settled += 1;
              if (settled > 2) return;
              results.push(
                ctx.continue(`Keep going (${settled}).`, {
                  context: ["The report needs a summary."],
                  ...(settled === 2 && { auth: BOB }),
                }),
                ctx.continue("Ignored."),
              );
            },
          },
        }),
      },
      name: "hook-continue-continues",
    });

    expect(inputs).toEqual(["Alice asks for the report.", "Keep going (1).", "Keep going (2)."]);
    expect(results).toEqual([
      { queued: true },
      { queued: false, reason: "already-queued" },
      { queued: true },
      { queued: false, reason: "already-queued" },
    ]);
    expect(log.filter((entry) => /^(admitted|principal):/u.test(entry))).toEqual([
      'admitted:{"channel":"runtime","channelName":"runtime"}',
      "principal:alice",
      'admitted:{"channel":"runtime","channelName":"runtime","hook":"until-done"}',
      "principal:none",
      'admitted:{"channel":"runtime","channelName":"runtime","hook":"until-done"}',
      "principal:bob",
    ]);
    const note = "sent automatically after the last turn, not by a person";
    expect(prompts[1]).toContain(note);
    expect(prompts[1]).toContain("The report needs a summary.");
    expect(prompts[2]?.split(note)).toHaveLength(3);
  });

  it("reports why a * handler's continuation wasn't queued, and offers none to other events", async () => {
    const results: unknown[] = [];
    const { inputs, log } = await runSession({
      drive: async ({ log }) => {
        await until(log, "turn:completed", 1);
      },
      hooks: {
        every: defineHook({
          events: {
            "*": (event, ctx) => {
              if (event.type === "turn.started") results.push(ctx.continue("Too early."));
            },
            "turn.started": (_event, ctx) => {
              // @ts-expect-error Only turn.settled and * handlers can continue.
              results.push(typeof ctx.continue);
            },
          },
        }),
      },
      name: "hook-continue-ineligible",
    });

    expect(results).toEqual(["undefined", { queued: false, reason: "not-settled" }]);
    expect(inputs).toEqual(["Alice asks for the report."]);
    expect(log.filter((entry) => entry === "turn:completed")).toHaveLength(1);
  });

  it("yields to a message that was waiting when the turn settled", async () => {
    let release!: () => void;
    const firstCall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = 0;
    const { inputs, log } = await runSession({
      drive: async ({ log, session }) => {
        await until(log, "principal:alice", 1);
        await session.send("Bob asks for the appendix.", { auth: ALICE, turnPolicy: "queue" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        release();
        await until(log, "turn:completed", 2);
        await (await session.send("Alice checks in.", { auth: ALICE })).result();
        await until(log, "turn:completed", 3);
      },
      firstCall,
      hooks: {
        "until-done": defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              settled += 1;
              if (settled === 1) ctx.continue("Keep going.");
            },
          },
        }),
      },
      name: "hook-continue-yields",
    });

    expect(inputs).toEqual([
      "Alice asks for the report.",
      "Bob asks for the appendix.",
      "Alice checks in.",
    ]);
    expect(log).not.toContain(
      'admitted:{"channel":"http","channelName":"http","hook":"until-done"}',
    );
  });

  it("runs no continuation when a clear cancels the turn that asked for it", async () => {
    let release!: () => void;
    const firstCall = new Promise<void>((resolve) => {
      release = resolve;
    });
    const results: unknown[] = [];
    const { inputs, log } = await runSession({
      drive: async ({ log, session }) => {
        await until(log, "principal:alice", 1);
        const cleared = await session.clear();
        await until(log, "turn:cancelled", 1);
        release();
        await cleared.result();
        await until(log, 'admitted:{"control":"clear"}', 1);
      },
      firstCall,
      hooks: {
        "until-done": defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              results.push(ctx.continue("Keep going."));
            },
          },
        }),
      },
      name: "hook-continue-cleared",
    });

    expect(results).toEqual([{ queued: false, reason: "not-completed" }]);
    expect(inputs).toEqual(["Alice asks for the report."]);
    expect(log.filter((entry) => entry.startsWith("turn:"))).toEqual(["turn:cancelled"]);
  });

  it("merges continuations from several hooks into one next turn, for one principal", async () => {
    const settled: Record<string, number> = { audit: 0, goal: 0, lint: 0, review: 0 };
    const results: Record<string, unknown[]> = { audit: [], goal: [], lint: [], review: [] };
    const { inputs, log, prompts } = await runSession({
      drive: async ({ log }) => {
        await until(log, "turn:completed", 2);
      },
      hooks: {
        goal: defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              if ((settled.goal! += 1) === 1) {
                results.goal!.push(ctx.continue("Keep working on the report."));
              }
            },
          },
        }),
        lint: defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              if ((settled.lint! += 1) === 1)
                results.lint!.push(ctx.continue("Fix the lint errors."));
            },
          },
        }),
        review: defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              if ((settled.review! += 1) === 1) {
                results.review!.push(ctx.continue("Review the summary.", { auth: ALICE }));
              }
            },
          },
        }),
        "zz-audit": defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              if ((settled.audit! += 1) === 1) {
                results.audit!.push(ctx.continue("Audit it.", { auth: BOB }));
              }
            },
          },
        }),
      },
      name: "hook-continue-merges",
    });

    expect(results).toEqual({
      audit: [{ queued: false, reason: "auth-conflict" }],
      goal: [{ queued: true }],
      lint: [{ queued: true }],
      review: [{ queued: true }],
    });
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("Keep working on the report.");
    expect(inputs[1]).toContain("Fix the lint errors.");
    expect(inputs[1]).toContain("Review the summary.");
    expect(inputs[1]).not.toContain("Audit it.");
    expect(log.filter((entry) => entry.startsWith("admitted:"))).toEqual([
      'admitted:{"channel":"runtime","channelName":"runtime"}',
      'admitted:{"channel":"runtime","channelName":"runtime","hook":"goal"}',
      'admitted:{"channel":"runtime","channelName":"runtime","hook":"lint"}',
      'admitted:{"channel":"runtime","channelName":"runtime","hook":"review"}',
    ]);
    expect(prompts[1]?.split("not by a person")).toHaveLength(2);
  });

  it.each(["turn.started", "delivery.admitted"] as const)(
    "lets the hook that cancelled a turn on %s redirect it, and no other hook",
    async (cancelOn) => {
      let started = 0;
      const results: Record<string, unknown[]> = { guard: [], other: [] };
      const { inputs, log } = await runSession({
        drive: async ({ log }) => {
          await until(log, "turn:completed", 1);
        },
        hooks: {
          guard: defineHook({
            events: {
              [cancelOn]: (_event: unknown, ctx: HookContext) => {
                started += 1;
                if (started === 1) ctx.cancel("The agent was about to edit test files.");
              },
              "turn.settled": (event, ctx) => {
                if (event.data.outcome !== "cancelled") return;
                results.guard!.push(ctx.continue("Fix the code without editing test files."));
              },
            },
          }),
          other: defineHook({
            events: {
              "turn.settled": (event, ctx) => {
                if (event.data.outcome !== "cancelled") return;
                results.other!.push(ctx.continue("Keep going."));
              },
            },
          }),
        },
        name: `hook-continue-redirects-${cancelOn.replace(".", "-")}`,
      });

      expect(results).toEqual({
        guard: [{ queued: true }],
        other: [{ queued: false, reason: "not-completed" }],
      });
      expect(log.filter((entry) => entry.startsWith("turn:"))).toEqual([
        "turn:cancelled",
        "turn:completed",
      ]);
      expect(inputs).toEqual(["Fix the code without editing test files."]);
    },
  );
});

describe("hook ctx.end()", () => {
  it("retires the session after turn.settled, drops continuations, and releases its address", async () => {
    let endedEvent: unknown;
    let resolvedAfterEnd: unknown = "still-open";
    const { inputs, log } = await runSession({
      drive: async ({ session, stream }) => {
        const events = await stream.nextUntil((event) => event.type === "session.ended");
        endedEvent = events.find((event) => event.type === "session.ended");
        const snap = await session.snapshot();
        resolvedAfterEnd = snap.events.some((event) => event.type === "session.ended")
          ? "ended"
          : "active";
      },
      hooks: {
        "keep-going": defineHook({
          events: {
            "turn.settled": (_event, ctx) => {
              ctx.continue("Should be dropped.");
            },
          },
        }),
        "finish-job": defineHook({
          events: {
            "turn.settled": (event, ctx) => {
              if (event.data.outcome === "completed") ctx.end("Job completed.");
            },
          },
        }),
      },
      name: "hook-end-turn-settled",
    });

    expect(inputs).toEqual(["Alice asks for the report."]);
    expect(log.filter((entry) => entry.startsWith("turn:"))).toEqual(["turn:completed"]);
    expect(endedEvent).toMatchObject({
      data: { cause: { hook: "finish-job" }, outcome: "completed" },
      type: "session.ended",
    });
    expect(resolvedAfterEnd).toBe("ended");
  });

  it.each(["turn.started", "session.started"] as const)(
    "cancels the turn before calling the model and retires the session on %s",
    async (endOn) => {
      let endedEvent: unknown;
      const { inputs, log } = await runSession({
        drive: async ({ stream }) => {
          const events = await stream.nextUntil((event) => event.type === "session.ended");
          endedEvent = events.find((event) => event.type === "session.ended");
        },
        hooks: {
          gate: defineHook({
            events: {
              [endOn]: (_event: unknown, ctx: HookContext) => {
                ctx.end("Session closed by policy.");
              },
            },
          }),
        },
        name: `hook-end-${endOn.replace(".", "-")}`,
      });

      expect(inputs).toEqual([]);
      expect(log.filter((entry) => entry.startsWith("turn:"))).toEqual(["turn:cancelled"]);
      expect(endedEvent).toMatchObject({
        data: { cause: { hook: "gate" }, outcome: "completed" },
        type: "session.ended",
      });
    },
  );

  it("retires the session between turns on context.settled without cancelling a turn", async () => {
    let endedEvent: unknown;
    const { log } = await runSession({
      drive: async ({ log, session, stream }) => {
        await until(log, "turn:completed", 1);
        await session.clear();
        const events = await stream.nextUntil((event) => event.type === "session.ended");
        endedEvent = events.find((event) => event.type === "session.ended");
      },
      hooks: {
        "after-clear": defineHook({
          events: {
            "context.settled": (event, ctx) => {
              if (event.data.kind === "clear") ctx.end("Retired after clear.");
            },
          },
        }),
      },
      name: "hook-end-after-clear",
    });

    expect(log.filter((entry) => entry.startsWith("turn:"))).toEqual(["turn:completed"]);
    expect(endedEvent).toMatchObject({
      data: { cause: { hook: "after-clear" }, outcome: "completed" },
      type: "session.ended",
    });
  });
});
