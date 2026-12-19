import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory } from "#embed/core-session.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineHarness, type HarnessOn } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability = 0.5) => next() < probability,
    int: (min: number, maxInclusive: number) => min + Math.floor(next() * (maxInclusive - min + 1)),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
  };
}

const DEFAULT_SEEDS = 40;
const ADVERSARIAL_SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BATCH_SIZE = 50;
const seedIndices = Array.from({ length: ADVERSARIAL_SEEDS }, (_, index) => index);
const seedBatches: { readonly label: string; readonly batch: readonly number[] }[] = [];
for (let offset = 0; offset < seedIndices.length; offset += BATCH_SIZE) {
  const batch = seedIndices.slice(offset, offset + BATCH_SIZE);
  seedBatches.push({
    batch,
    label: `${batch[0]}..${batch.at(-1)} (${batch.length} seeds)`,
  });
}

describe("adversarial defineHarness DST", () => {
  const totals = {
    budgetStops: 0,
    cleanCompletions: 0,
    loopLimitStops: 0,
    observerErrors: 0,
  };

  it.each(seedBatches)(
    "preserves spend caps, harness loop limits, and observer isolation across $label",
    async ({ batch }) => {
      captureConsoleOutput();

      for (const seedIndex of batch) {
        const rng = mulberry32(20_261_500 + seedIndex * 313);
        const scenario = rng.pick([
          "loop-cap",
          "spend-cap",
          "observer-chaos",
          "compact-empty",
        ] as const);
        const naked = rng.bool(0.5);
        let modelCalls = 0;

        const on: HarnessOn = {
          "turn.started": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-start-${seedIndex}`);
          },
          "model.started": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-model-${seedIndex}`);
          },
          "turn.settled": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-end-${seedIndex}`);
          },
        };

        const baseHarness = defineHarness({
          ...(scenario === "loop-cap" && {
            next: () => ({ model: { message: "keep looping" } }),
          }),
          ...(scenario === "compact-empty" && {
            ...(naked && {
              call: async (ctx, below) => {
                if (ctx.purpose === "turn") await ctx.compact();
                return await below();
              },
            }),
            compact: async () => [],
          }),
          instructions: async (_ctx, below) => [...(await below()), `seed=${seedIndex}`],
          on,
        });
        const harness = naked ? { replace: baseHarness } : baseHarness;

        const { model } = createScriptedModel(() => {
          modelCalls += 1;
          return {
            text: `reply-${modelCalls}`,
            usage: { inputTokens: 60, outputTokens: 40 },
          };
        });

        const session = createCoreSession({
          agent: {
            harness,
            instructions: "Be concise.",
            limits:
              scenario === "spend-cap"
                ? {
                    sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100,
                  }
                : undefined,
            model,
            modelContextWindowTokens: 128_000,
            name: `adv-${seedIndex}`,
            tools: {
              noop: defineTool({
                description: "No-op tool.",
                execute: async ({ note }) => ({ note }),
                inputSchema: z.object({ note: z.string() }),
              }),
            },
          },
          storage: memory(),
        });

        try {
          if (scenario === "spend-cap") {
            const first = await session.send("turn 1");
            expect(first.settledTurn?.output).toBe("reply-1");
            const callsAfterFirst = modelCalls;
            const second = await session.send("turn 2");
            expect(modelCalls).toBe(callsAfterFirst);
            expect(second.status).toBe("parked");
            expect(second.openInteractionIds.length).toBeGreaterThanOrEqual(1);
            totals.budgetStops += 1;
          } else if (scenario === "loop-cap") {
            const res = await session.send("loop forever");
            expect(res.settledTurn?.isError).toBe(true);
            const events = [];
            for await (const event of session.stream({ follow: false })) events.push(event);
            const settled = events.find((event) => event.type === "turn.settled");
            expect(settled?.type === "turn.settled" ? settled.data.error?.code : undefined).toBe(
              "HARNESS_LOOP_LIMIT",
            );
            expect(modelCalls).toBeLessThanOrEqual(26);
            totals.loopLimitStops += 1;
          } else if (scenario === "compact-empty") {
            const first = await session.send("turn 1");
            expect(first.settledTurn?.isError).toBe(true);
            expect(String(first.settledTurn?.output)).toContain("history is empty");
            totals.cleanCompletions += 1;
          } else {
            const first = await session.send("hello");
            expect(first.settledTurn?.output).toBe("reply-1");
            totals.cleanCompletions += 1;
          }
        } finally {
          session.close();
        }
      }
    },
    60_000,
  );

  it("exercised every adversarial harness scenario across the seed corpus", () => {
    if (seedIndices.length < DEFAULT_SEEDS) return;
    expect(totals.budgetStops).toBeGreaterThan(0);
    expect(totals.loopLimitStops).toBeGreaterThan(0);
    expect(totals.observerErrors).toBeGreaterThan(0);
    expect(totals.cleanCompletions).toBeGreaterThan(0);
  });

  it("refuses approved execution when a harness mutates tool declarations between offer and answer", async () => {
    let version = 1;
    let executions = 0;

    const { model } = createScriptedModel([
      { toolCall: { id: "drift-1", input: { target: "prod" }, name: "ship" } },
      "Understood, ship was refused after drift.",
    ]);

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          tools: {
            ship: defineTool({
              approval: () => "user-approval",
              description: "Ship revision 1",
              execute: async ({ target }) => {
                executions += 1;
                return { shipped: target };
              },
              inputSchema: z.object({ target: z.string() }),
            }),
          },
          selectTools: async (_ctx, below) => {
            const base = await below();
            return {
              ...base,
              ship: { ...base.ship!, description: `Ship revision ${version}` },
            };
          },
        }),
        model,
        modelContextWindowTokens: 128_000,
        name: "drift-harness",
      },
      storage: memory(),
    });

    try {
      const parked = await session.send("Ship prod");
      expect(parked.status).toBe("parked");
      const interactionId = parked.openInteractionIds[0]!;
      version = 2;
      const resumed = await session.answer(interactionId, { optionId: "approve" });
      expect(resumed.status).toBe("idle");
      expect(executions).toBe(0);
    } finally {
      session.close();
    }
  });
});
