import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory } from "#embed/core-session.js";
import {
  CoreHostNotRegisteredError,
  coreHost,
  resolvedCoreHost,
  withCoreHost,
  type HostPorts,
} from "#context/core-host.js";
import { createScriptedModel } from "#testing/scripted-model.js";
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
  };
}

const DEFAULT_RUNS = 20;
const CORE_HOST_DST_RUNS = Number(process.env.DST_SEEDS ?? DEFAULT_RUNS);
const BATCH_SIZE = 50;
const runIndices = Array.from({ length: CORE_HOST_DST_RUNS }, (_, index) => index);
const runBatches: { readonly label: string; readonly batch: readonly number[] }[] = [];
for (let offset = 0; offset < runIndices.length; offset += BATCH_SIZE) {
  const batch = runIndices.slice(offset, offset + BATCH_SIZE);
  runBatches.push({
    batch,
    label: `${batch[0]}..${batch.at(-1)} (${batch.length} runs)`,
  });
}

describe("HostPorts concurrent isolation and fault-injection DST", () => {
  it.each(runBatches)(
    "isolates HostPorts across concurrent sessions under injected attachment and telemetry faults across $label",
    async ({ batch }) => {
      const outerBefore = coreHost();

      for (const run of batch) {
        const rng = mulberry32(20_261_300 + run * 97);
        const sessionCount = 4;
        const recordedErrors = new Map<string, string[]>();
        const observedUserAgents = new Map<string, string[]>();

        const outcomes = await Promise.all(
          Array.from({ length: sessionCount }, async (_, index) => {
            const tenant = `tenant-${run}-${index}`;
            const failHydrate = rng.bool(0.35);
            const failStage = !failHydrate && rng.bool(0.3);
            const delayMs = rng.int(0, 8);
            const errors: string[] = [];
            const agents: string[] = [];
            recordedErrors.set(tenant, errors);
            observedUserAgents.set(tenant, agents);

            const hostPorts: HostPorts = {
              attachments: {
                hydrateSandboxAttachments: async (messages) => {
                  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
                  agents.push(resolvedCoreHost().telemetry.packageUserAgent());
                  if (failHydrate) throw new Error(`hydrate-fault:${tenant}`);
                  return [...messages];
                },
                moveToolResultFilesToUserMessages: (messages) => [...messages],
                stageAttachmentsToSandbox: async (message) => {
                  agents.push(resolvedCoreHost().telemetry.packageUserAgent());
                  if (failStage) throw new Error(`stage-fault:${tenant}`);
                  return message;
                },
                stageHistoryAttachments: async (messages) => [...messages],
                stageToolResultMedia: async (messages) => [...messages],
              },
              telemetry: {
                packageUserAgent: () => `ua/${tenant}`,
                recordErrorOnActiveSpan: (message) => {
                  errors.push(message);
                },
              },
            };

            const { model } = createScriptedModel([
              { toolCall: { id: `call-${tenant}`, input: { label: tenant }, name: "ping" } },
              `done:${tenant}`,
            ]);
            const session = createCoreSession({
              agent: {
                instructions: "Use ping then reply.",
                model,
                modelContextWindowTokens: 128_000,
                name: tenant,
                tools: {
                  ping: defineTool({
                    description: "Ping tool.",
                    execute: async ({ label }) => ({
                      label,
                      ua: resolvedCoreHost().telemetry.packageUserAgent(),
                    }),
                    inputSchema: z.object({ label: z.string() }),
                  }),
                },
              },
              hostPorts,
              sessionId: tenant,
              storage: memory(),
            });

            try {
              let result: Awaited<ReturnType<typeof session.send>> | undefined;
              let caught: unknown;
              try {
                result = await session.send(`hello ${tenant}`);
              } catch (error) {
                caught = error;
              }
              return { caught, failHydrate, failStage, result, tenant };
            } finally {
              session.close();
            }
          }),
        );

        for (const { caught, failHydrate, failStage, result, tenant } of outcomes) {
          const agents = observedUserAgents.get(tenant) ?? [];
          expect(agents.length).toBeGreaterThan(0);
          for (const ua of agents) {
            expect(ua).toBe(`ua/${tenant}`);
          }
          if (failStage) {
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).toContain(`stage-fault:${tenant}`);
          } else if (failHydrate) {
            expect(caught === undefined ? result?.settledTurn?.isError : true).toBe(true);
          } else {
            expect(caught).toBeUndefined();
            expect(result?.settledTurn?.output).toBe(`done:${tenant}`);
          }
        }
      }

      expect(coreHost()).toBe(outerBefore);
    },
    60_000,
  );

  it("restores outer scope on throw and fails closed for every unregistered contract port", async () => {
    const outer = coreHost();
    await expect(
      withCoreHost(
        {
          telemetry: {
            packageUserAgent: () => "inner-throwing/1.0",
            recordErrorOnActiveSpan: () => {},
          },
        },
        async () => {
          expect(resolvedCoreHost().telemetry.packageUserAgent()).toBe("inner-throwing/1.0");
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");
    expect(coreHost()).toBe(outer);

    await withCoreHost({}, () => {
      const ports = resolvedCoreHost();
      expect(() =>
        ports.webSearchProvider.resolveWebSearchBackend({
          gateway: false,
          provider: "openai",
        } as never),
      ).toThrow(CoreHostNotRegisteredError);
      expect(() => ports.webSearchProvider.resolveWebSearchProviderTool("openai")).toThrow(
        CoreHostNotRegisteredError,
      );
      expect(() =>
        ports.backgroundTasks.dispatchCalls({} as never, {
          calls: [{ input: {}, toolCallId: "c1", toolName: "bg" }],
          clearances: {},
          tools: { get: () => undefined },
          turnId: "t1",
        }),
      ).toThrow(CoreHostNotRegisteredError);
    });
  });
});
