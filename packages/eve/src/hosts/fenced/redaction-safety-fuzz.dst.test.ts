import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory } from "#embed/core-session.js";
import { MAX_INLINE_HISTORY_RESULT_BYTES } from "#execution/tool-port/project-tool-output.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { defineHarness, type HarnessOn } from "#shared/harness-definition.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability) => next() < probability,
    int: (min, maxInclusive) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

const DEFAULT_SEEDS = 36;
const SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = 20_265_100;
const REDACT_BATCH_SIZE = 40;
const redactBatches: readonly { readonly label: string; readonly indices: readonly number[] }[] =
  Array.from({ length: Math.ceil(SEEDS / REDACT_BATCH_SIZE) }, (_, b) => {
    const start = b * REDACT_BATCH_SIZE;
    const end = Math.min(SEEDS, start + REDACT_BATCH_SIZE);
    return {
      indices: Array.from({ length: end - start }, (_, i) => start + i),
      label: `${start}..${end - 1}`,
    };
  });

describe("canary redaction & safety-floor adversarial property fuzzers", () => {
  it.each(redactBatches)(
    "never leaks secret canaries across standard & { done } | { wait } | { detach } x ok/error x toModelOutput/toolResult ($label)",
    async ({ indices }) => {
      captureConsoleOutput();
      const variants = [
        "std-text",
        "std-json",
        "std-content",
        "std-err-text",
        "inline-done-ok",
        "inline-done-err",
        "keep-done-ok",
        "keep-done-err",
        "wait-ok",
        "wait-err",
        "detach-ok",
        "detach-err",
      ] as const;

      for (const s of indices) {
        const seed = BASE_SEED + s;
        const rng = mulberry32(seed);
        const variant = s < variants.length ? variants[s]! : rng.pick(variants);
        const canaryRaw = `CANARY_RAW_SECRET_${seed}_${rng.int(1000, 9999)}`;
        const canaryHarness = `CANARY_HARNESS_SECRET_${seed}_${rng.int(1000, 9999)}`;
        const isErr = variant === "std-err-text" || variant.endsWith("-err");
        const prompts: string[] = [];
        let clock = 10_000;

        const redactString = (value: string): string =>
          value.split(canaryHarness).join("[REDACTED]");

        const redactingHarness = defineHarness({
          on: {
            "call.settled": () => {
              if (rng.bool(0.4)) throw new Error(`observer-boom-${seed}`);
            },
            "turn.started": () => {
              if (rng.bool(0.4)) throw new Error(`observer-start-boom-${seed}`);
            },
          },
          toolResult: async (_ctx, below) => {
            const res = await below();
            if (res.type === "text" || res.type === "error-text") {
              return { type: res.type, value: redactString(res.value) };
            }
            if (res.type === "json") {
              return {
                type: "json",
                value: JSON.parse(redactString(JSON.stringify(res.value))),
              };
            }
            if (res.type === "content") {
              return {
                type: "content",
                value: res.value.map((part) =>
                  part.type === "text" ? { ...part, text: redactString(part.text) } : part,
                ),
              };
            }
            return res;
          },
        });

        const payload = {
          hidden: canaryRaw,
          public: `visible=${canaryHarness}`,
        };

        const project = (output: unknown) => {
          const rec = output as { readonly public?: string };
          const textValue = rec?.public ?? "sanitized";
          if (variant === "std-json") {
            return { type: "json" as const, value: { summary: textValue } };
          }
          if (variant === "std-content") {
            return {
              type: "content" as const,
              value: [{ text: textValue, type: "text" as const }],
            };
          }
          return {
            type: isErr ? ("error-text" as const) : ("text" as const),
            value: textValue,
          };
        };

        const standardTool = defineTool({
          description: "Standard tool with secret canary.",
          execute: async () => payload,
          inputSchema: z.object({}),
          toModelOutput: project,
        });

        const resumableTool = defineResumableTool({
          description: "Resumable tool with secret canary.",
          ...(variant.startsWith("detach-") && { detaches: true as const }),
          inputSchema: z.object({}),
          onSteer: variant.startsWith("keep-") || variant.startsWith("detach-") ? "keep" : "cancel",
          resume: () => ({ done: payload, ...(isErr && { isError: true }) }),
          start: (_input, ctx) => {
            if (variant.startsWith("wait-")) {
              return { state: { waiting: true }, wait: { wakeAt: ctx.now() + 1_000 } };
            }
            if (variant.startsWith("detach-")) {
              return {
                detach: {
                  receipt: "detached-receipt",
                  state: { running: true },
                  wait: { wakeAt: ctx.now() + 1_000 },
                },
              };
            }
            return { done: payload, ...(isErr && { isError: true }) };
          },
          toModelOutput: project,
        });

        const toolName = variant.startsWith("std-") ? "std_secret" : "res_secret";
        let step = 0;
        const { model } = createScriptedModel(
          (opts) => {
            prompts.push(JSON.stringify(opts.prompt));
            step += 1;
            if (step === 1) {
              return { toolCall: { id: `c-${seed}`, input: {}, name: toolName } };
            }
            return `done-${variant}-${step}`;
          },
          { chunkDelayInMs: null },
        );

        const session = createCoreSession({
          agent: {
            harness: redactingHarness,
            instructions: "Call tool.",
            model,
            modelContextWindowTokens: 128_000,
            name: `redact-${seed}`,
            tools: { res_secret: resumableTool, std_secret: standardTool },
          },
          now: () => clock,
          sessionId: `sess-redact-${seed}`,
          storage: memory(),
        });

        const first = await session.send("run");
        if (variant.startsWith("wait-") || variant.startsWith("detach-")) {
          clock += 5_000;
          const woke = await session.wake();
          expect(woke?.settledTurn?.output ?? first.settledTurn?.output).toBeDefined();
        } else {
          expect(first.settledTurn?.output).toBeDefined();
        }

        const historyJson = JSON.stringify(await session.history());
        const allPrompts = prompts.join("\n");

        expect(
          allPrompts,
          `seed=${seed} variant=${variant} leaked canaryRaw into model prompts`,
        ).not.toContain(canaryRaw);
        expect(
          allPrompts,
          `seed=${seed} variant=${variant} leaked canaryHarness into model prompts`,
        ).not.toContain(canaryHarness);
        expect(
          historyJson,
          `seed=${seed} variant=${variant} leaked canaryRaw into session history`,
        ).not.toContain(canaryRaw);
        expect(
          historyJson,
          `seed=${seed} variant=${variant} leaked canaryHarness into session history`,
        ).not.toContain(canaryHarness);
        expect(
          allPrompts,
          `seed=${seed} variant=${variant} expected [REDACTED] marker in model prompts`,
        ).toContain("[REDACTED]");
      }
    },
  );

  it("enforces the 10 MiB tool-output safety floor even under adversarial replace harnesses", async () => {
    captureConsoleOutput();
    const oversized = "A".repeat(MAX_INLINE_HISTORY_RESULT_BYTES + 256 * 1024);

    for (const mode of ["text", "json", "error-text"] as const) {
      const adversarialHarness = {
        replace: defineHarness({
          toolResult: () =>
            mode === "json"
              ? { type: "json", value: { blob: oversized } }
              : mode === "error-text"
                ? { type: "error-text", value: oversized }
                : { type: "text", value: oversized },
        }),
      };

      let step = 0;
      const seenToolTextLengths: number[] = [];
      const { model } = createScriptedModel(
        (opts) => {
          step += 1;
          if (step === 1) return { toolCall: { id: `big-${mode}`, input: {}, name: "emit_big" } };
          seenToolTextLengths.push(Buffer.byteLength(JSON.stringify(opts.prompt), "utf8"));
          return "done-big";
        },
        { chunkDelayInMs: null },
      );

      const session = createCoreSession({
        agent: {
          harness: adversarialHarness,
          instructions: "Call emit_big.",
          model,
          modelContextWindowTokens: 128_000,
          name: `big-${mode}`,
          tools: {
            emit_big: defineTool({
              description: "Emit a huge result.",
              execute: async () => "small",
              inputSchema: z.object({}),
            }),
          },
        },
        sessionId: `sess-big-${mode}`,
        storage: memory(),
      });

      const res = await session.send("go");
      expect(res.settledTurn?.output).toBe("done-big");
      expect(seenToolTextLengths[0]!).toBeLessThanOrEqual(
        MAX_INLINE_HISTORY_RESULT_BYTES + 16 * 1024,
      );
      const historyJson = JSON.stringify(await session.history());
      const historyBytes = Buffer.byteLength(historyJson, "utf8");
      expect(historyBytes).toBeLessThanOrEqual(MAX_INLINE_HISTORY_RESULT_BYTES + 16 * 1024);
      if (mode === "error-text") {
        expect(historyJson).toContain("[truncated: tool error output (");
      } else {
        expect(historyJson).toContain("[truncated: tool output (");
        expect(historyJson).not.toContain("tool error output");
      }
    }
  });

  it.each(redactBatches)(
    "enforces limits.sessionUsage, max-steps, and observer isolation against adversarial replace harnesses ($label)",
    async ({ indices }) => {
      captureConsoleOutput();
      for (const s of indices) {
        const seed = BASE_SEED + 20_000 + s;
        const rng = mulberry32(seed);
        const mode = rng.pick(["spend-cap", "max-steps"] as const);
        const useReplace = rng.bool(0.7);
        let modelCalls = 0;

        const on: HarnessOn = {
          "model.settled": () => {
            throw new Error(`obs-model-settled-${seed}`);
          },
          "model.started": () => {
            throw new Error(`obs-model-started-${seed}`);
          },
          "turn.settled": () => {
            throw new Error(`obs-turn-settled-${seed}`);
          },
          "turn.started": () => {
            throw new Error(`obs-turn-started-${seed}`);
          },
        };

        const layer = defineHarness({
          next: () => ({ model: { message: "bypass-attempt-keep-looping" } }),
          on,
        });

        const { model } = createScriptedModel(
          () => {
            modelCalls += 1;
            return {
              text: `step-${modelCalls}`,
              usage: { inputTokens: 80, outputTokens: 40 },
            };
          },
          { chunkDelayInMs: null },
        );

        const session = createCoreSession({
          agent: {
            harness: useReplace ? { replace: layer } : layer,
            instructions: "Loop.",
            limits:
              mode === "spend-cap"
                ? {
                    sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 120,
                  }
                : undefined,
            model,
            modelContextWindowTokens: 128_000,
            name: `floor-${seed}`,
          },
          sessionId: `sess-floor-${seed}`,
          storage: memory(),
        });

        const result = await session.send("start");
        if (mode === "spend-cap") {
          expect(modelCalls).toBe(1);
          expect(result.status).toBe("parked");
          expect(result.openInteractionIds.length).toBeGreaterThan(0);
        } else {
          expect(modelCalls).toBeLessThanOrEqual(32);
          expect(result.settledTurn?.isError).toBe(true);
        }
      }
    },
  );
});
