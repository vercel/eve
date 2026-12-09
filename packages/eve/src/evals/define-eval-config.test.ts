import { describe, expect, expectTypeOf, it } from "vitest";

import { defineEvalConfig } from "#evals/define-eval-config.js";
import { defineEval } from "#evals/define-eval.js";
import type { EveEvalConfigInput } from "#evals/types.js";

const TEST_MODEL = "openai/gpt-5.4-mini";

function defineInvalidConfig(input: Partial<EveEvalConfigInput> & Record<string, unknown>): void {
  defineEvalConfig(input as EveEvalConfigInput);
}

describe("defineEvalConfig", () => {
  it("infers setup context for teardown and evals", () => {
    class Database {
      query() {
        return 42;
      }
    }
    const config = defineEvalConfig({
      async setup() {
        return { database: new Database() };
      },
      teardown(context) {
        expectTypeOf(context).toEqualTypeOf<{ database: Database } | undefined>();
      },
    });
    const evaluation = defineEval<typeof config>({
      test(t) {
        expectTypeOf(t.context).toEqualTypeOf<{ database: Database }>();
        expectTypeOf(t.context.database.query()).toEqualTypeOf<number>();
      },
    });
    expect(evaluation._tag).toBe("EveEval");
  });

  it("infers undefined without setup", () => {
    const config = defineEvalConfig({
      teardown(context) {
        expectTypeOf(context).toEqualTypeOf<undefined>();
      },
    });
    defineEval<typeof config>({
      test(t) {
        expectTypeOf(t.context).toEqualTypeOf<undefined>();
      },
    });
  });

  it("preserves optional context when setup may return nothing", () => {
    const config = defineEvalConfig({
      setup(): Map<string, number> | undefined {
        return undefined;
      },
      teardown(context) {
        expectTypeOf(context).toEqualTypeOf<Map<string, number> | undefined>();
      },
    });
    defineEval<typeof config>({
      test(t) {
        expectTypeOf(t.context).toEqualTypeOf<Map<string, number> | undefined>();
      },
    });
  });

  it("returns a tagged config from valid input", () => {
    const config = defineEvalConfig({
      judge: { model: TEST_MODEL },
      maxConcurrency: 4,
      timeoutMs: 30000,
    });

    expect(config._tag).toBe("EveEvalConfig");
    expect(config.judge?.model).toBe(TEST_MODEL);
    expect(config.maxConcurrency).toBe(4);
    expect(config.timeoutMs).toBe(30000);
  });

  it("accepts an empty config (judge is optional)", () => {
    const config = defineEvalConfig({});
    expect(config._tag).toBe("EveEvalConfig");
    expect(config.judge).toBeUndefined();
  });

  it("allows judge settings to use the default decision model", () => {
    expect(defineEvalConfig({ judge: {} }).judge).toEqual({});
  });

  it("accepts each targetAuth scheme with a string or function token", () => {
    const token = () => "fresh-token";
    for (const targetAuth of [
      { bearer: token },
      { basic: { username: "eve", password: "secret" } },
      { vercelOidc: { token } },
    ]) {
      expect(defineEvalConfig({ targetAuth }).targetAuth).toBe(targetAuth);
    }
  });

  it("accepts a targetAuth resolver without calling it at config load", () => {
    const targetAuth = () => {
      throw new Error("The target is not yet known");
    };
    expect(defineEvalConfig({ targetAuth }).targetAuth).toBe(targetAuth);
  });

  it("rejects a targetAuth without exactly one usable scheme", () => {
    for (const targetAuth of [
      null,
      {},
      { bearer: "a", vercelOidc: { token: "b" } },
      { bearer: "a", vercelOidc: undefined },
      { bearer: undefined },
      { basic: { password: "secret" } },
      { vercelOidc: null },
    ]) {
      expect(() => defineInvalidConfig({ targetAuth: targetAuth as never })).toThrow(
        "`targetAuth` must set exactly one of",
      );
    }
  });

  it("rejects a non-positive maxConcurrency", () => {
    expect(() => defineInvalidConfig({ maxConcurrency: 0 })).toThrow(
      "`maxConcurrency` must be a positive integer",
    );
    expect(() => defineInvalidConfig({ maxConcurrency: -1 })).toThrow(
      "`maxConcurrency` must be a positive integer",
    );
    expect(() => defineInvalidConfig({ maxConcurrency: 1.5 })).toThrow(
      "`maxConcurrency` must be a positive integer",
    );
  });

  it("rejects a non-positive or non-integer repeat", () => {
    for (const repeat of [0, -1, 1.5]) {
      expect(() => defineInvalidConfig({ repeat })).toThrow("`repeat` must be a positive integer");
    }
  });

  it("rejects an invalid timeoutMs", () => {
    expect(() => defineInvalidConfig({ timeoutMs: -1 })).toThrow(
      "`timeoutMs` must be a non-negative finite number",
    );
  });

  it("rejects a non-array reporters", () => {
    expect(() => defineInvalidConfig({ reporters: {} as never })).toThrow(
      "`reporters` must be an array",
    );
  });

  it("rejects a non-function teardown", () => {
    expect(() => defineInvalidConfig({ teardown: {} as never })).toThrow(
      "`teardown` must be a function",
    );
  });

  it("rejects a non-function setup", () => {
    expect(() => defineInvalidConfig({ setup: {} as never })).toThrow("`setup` must be a function");
  });

  it("accepts target, maxSpendUsd, and gate", () => {
    const gate = () => ({ passed: true });
    const config = defineEvalConfig({ target: "none", maxSpendUsd: 2.5, gate });
    expect(config.target).toBe("none");
    expect(config.maxSpendUsd).toBe(2.5);
    expect(config.gate).toBe(gate);
    expect(defineEvalConfig({ target: "agent" }).target).toBe("agent");
  });

  it("rejects an unknown target", () => {
    expect(() => defineInvalidConfig({ target: "model" as never })).toThrow(
      '`target` must be "agent" or "none"',
    );
  });

  it("rejects targetAuth with target none", () => {
    expect(() => defineInvalidConfig({ target: "none", targetAuth: { bearer: "a" } })).toThrow(
      '`targetAuth` cannot be set with `target: "none"`',
    );
    expect(defineEvalConfig({ target: "agent", targetAuth: { bearer: "a" } }).target).toBe("agent");
  });

  it("rejects an invalid maxSpendUsd", () => {
    for (const maxSpendUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5"]) {
      expect(() => defineInvalidConfig({ maxSpendUsd: maxSpendUsd as never })).toThrow(
        "`maxSpendUsd` must be a positive finite number",
      );
    }
  });

  it("rejects a non-function gate", () => {
    expect(() => defineInvalidConfig({ gate: {} as never })).toThrow("`gate` must be a function");
  });
});
