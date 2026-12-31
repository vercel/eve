import { describe, expect, it, vi } from "vitest";
import { createInProcessToolStubs } from "#tool-stubs/in-process-host.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { readInProcessStubFailure } from "#tool-stubs/in-process-state.js";
import { parseToolStubs } from "#tool-stubs/rules.js";
import { StubPlayback } from "#tool-stubs/playback.js";

function matches(schema: JsonObject | boolean, value: JsonValue): boolean {
  const playback = new StubPlayback(
    parseToolStubs([
      { id: "rule", tool: "lookup", match: { value: schema }, outcome: { response: "matched" } },
    ]),
  );
  return playback.call({ callId: "call", tool: "lookup", input: { value } }).kind === "stub";
}

describe("supported tool stub constraints", () => {
  it("matches model-written text with string patterns", () => {
    const constraint = { type: "string", pattern: "\\b[Mm]ilk\\b" };
    for (const title of ["Buy milk", "Buy milk at the store", "Buy whole-fat milk"]) {
      expect(matches(constraint, title)).toBe(true);
    }
    expect(matches(constraint, "Walk the dog")).toBe(false);
    expect(matches(constraint, "Buy milkshake")).toBe(false);
    expect(matches(constraint, 42)).toBe(false);
  });

  it("matches scalar values without coercion", () => {
    expect(matches({ enum: ["open", 1, false, null] }, "open")).toBe(true);
    expect(matches({ enum: ["open", 1, false, null] }, "1")).toBe(false);
    expect(matches({ type: "number", minimum: 1, maximum: 3 }, 2)).toBe(true);
    expect(matches({ type: "number", minimum: 1, maximum: 3 }, 4)).toBe(false);
  });

  it("combines nested properties, array constraints, and alternatives", () => {
    const constraint = {
      type: "object",
      required: ["tags"],
      properties: {
        tags: { type: "array", items: { type: "string" }, contains: { const: "urgent" } },
        status: { anyOf: [{ const: "open" }, { const: "pending" }] },
      },
    };
    expect(matches(constraint, { tags: ["urgent"], extra: true })).toBe(true);
    expect(matches(constraint, { tags: ["urgent"], status: "pending" })).toBe(true);
    expect(matches(constraint, { tags: [] })).toBe(false);
    expect(matches(constraint, { tags: ["urgent"], status: "closed" })).toBe(false);
    expect(matches(constraint, {})).toBe(false);
  });

  it("does not mutate schemas or arguments or apply defaults", () => {
    const schema = { properties: { status: { default: "open" } } };
    const value = { untouched: true };
    expect(matches(schema, value)).toBe(true);
    expect(value).toEqual({ untouched: true });
    expect(schema).toEqual({ properties: { status: { default: "open" } } });
  });

  it("skips default materialization during matching even for array-item defaults", () => {
    const schema: JsonObject = {
      type: "array",
      items: {
        type: "object",
        properties: {
          payload: { default: { blob: "x".repeat(1024) } },
        },
      },
    };
    const playback = new StubPlayback(
      parseToolStubs([
        { id: "rule", tool: "lookup", match: { value: schema }, outcome: { response: "matched" } },
      ]),
    );
    const cloneSpy = vi.spyOn(globalThis, "structuredClone");
    try {
      const value = Array.from({ length: 100 }, () => ({}));
      const result = playback.call({ callId: "call", tool: "lookup", input: { value } });
      expect(result.kind).toBe("stub");
      expect(cloneSpy).not.toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
  });

  it("fails closed with an error instead of falling through to real execution on validation exhaustion", () => {
    const arraySchema: JsonObject = { type: "array", items: { type: "integer" } };
    const playback = new StubPlayback(
      parseToolStubs([
        {
          id: "large-array",
          tool: "lookup",
          match: { value: arraySchema },
          outcome: { response: "matched" },
        },
      ]),
    );
    const withinBudget = Array.from({ length: 99_999 }, () => 1);
    expect(
      playback.call({ callId: "ok", tool: "lookup", input: { value: withinBudget } }).kind,
    ).toBe("stub");

    const overBudget = Array.from({ length: 100_000 }, () => 1);
    const exceeded = playback.call({
      callId: "over",
      tool: "lookup",
      input: { value: overBudget },
    });
    expect(exceeded.kind).toBe("error");
    if (exceeded.kind === "error") {
      expect(exceeded.error).toContain("large-array");
      expect(exceeded.error).toContain("complexity budget");
    }
    expect(playback.call({ callId: "over", tool: "lookup", input: { value: overBudget } })).toEqual(
      exceeded,
    );

    const negatedPlayback = new StubPlayback(
      parseToolStubs([
        {
          id: "negated",
          tool: "lookup",
          match: { value: { not: arraySchema } },
          outcome: { response: "matched" },
        },
      ]),
    );
    expect(
      negatedPlayback.call({ callId: "neg-over", tool: "lookup", input: { value: overBudget } })
        .kind,
    ).toBe("error");

    const scopedPlayback = new StubPlayback(
      parseToolStubs([
        {
          id: "scoped",
          tool: "lookup",
          match: { value: arraySchema, mode: { const: "batch" } },
          outcome: { response: "matched" },
        },
        {
          id: "fallback",
          tool: "lookup",
          match: {},
          outcome: { response: "fallback" },
        },
      ]),
    );
    expect(
      scopedPlayback.call({
        callId: "other-mode",
        tool: "lookup",
        input: { value: overBudget, mode: "single" },
      }),
    ).toMatchObject({ kind: "stub", ruleId: "fallback" });
    expect(
      scopedPlayback.call({
        callId: "missing-mode",
        tool: "lookup",
        input: { value: overBudget },
      }),
    ).toMatchObject({ kind: "stub", ruleId: "fallback" });
    expect(
      scopedPlayback.call({
        callId: "matching-mode",
        tool: "lookup",
        input: { value: overBudget, mode: "batch" },
      }).kind,
    ).toBe("error");
  });

  it("fails closed with an error instead of falling through to real execution on unsupported or over-limit patterns", () => {
    for (const [id, pattern, value, expectedError] of [
      ["backref", "^(\\w+)-\\1$", "abc-abc", "unsupported pattern"],
      ["compile-capped", "^(ab){1,2048}$", "abc", "complexity budget"],
    ] as const) {
      const playback = new StubPlayback([
        {
          id,
          tool: "lookup",
          match: { value: { type: "string", pattern } },
          outcome: { response: "matched" },
        },
      ]);
      const result = playback.call({ callId: id, tool: "lookup", input: { value } });
      expect(result.kind).toBe("error");
      if (result.kind === "error") {
        expect(result.error).toContain(id);
        expect(result.error).toContain(expectedError);
      }
    }

    const negated = new StubPlayback([
      {
        id: "neg-capped",
        tool: "lookup",
        match: { value: { not: { type: "string", pattern: "^(ab){1,2048}$" } } },
        outcome: { response: "matched" },
      },
    ]);
    expect(negated.call({ callId: "neg", tool: "lookup", input: { value: "abc" } }).kind).toBe(
      "error",
    );

    const scoped = new StubPlayback([
      {
        id: "scoped-backref",
        tool: "lookup",
        match: { value: { type: "string", pattern: "^(\\w+)-\\1$" }, mode: { const: "batch" } },
        outcome: { response: "matched" },
      },
      {
        id: "fallback",
        tool: "lookup",
        match: {},
        outcome: { response: "fallback" },
      },
    ]);
    expect(
      scoped.call({
        callId: "other-mode",
        tool: "lookup",
        input: { value: "abc-abc", mode: "single" },
      }),
    ).toMatchObject({ kind: "stub", ruleId: "fallback" });
    expect(
      scoped.call({
        callId: "matching-mode",
        tool: "lookup",
        input: { value: "abc-abc", mode: "batch" },
      }).kind,
    ).toBe("error");
  });

  it("persists matcher exhaustion errors as session failures in the in-process stub host", async () => {
    const toolStubs = createInProcessToolStubs();
    const scope = {
      rules: parseToolStubs([
        {
          id: "large-array",
          tool: "lookup",
          match: { value: { type: "array", items: { type: "integer" } } },
          outcome: { response: "matched" },
        },
      ]),
      token: "tok-limit-test",
    };
    const sessionId = "session-limit-test";
    const overBudget = Array.from({ length: 100_000 }, () => 1);
    await toolStubs.serve(scope, sessionId, async () => {
      const result = await toolStubs.call(scope, {
        callId: "over",
        tool: "lookup",
        input: { value: overBudget },
      });
      expect(result.kind).toBe("error");
    });
    expect(readInProcessStubFailure(sessionId)).toContain("large-array");
    expect(readInProcessStubFailure(sessionId)).toContain("complexity budget");
  });
});

const invalid: JsonObject[] = [
  { unknown: true },
  { $ref: "#" },
  { format: "email" },
  { $schema: "https://json-schema.org/draft/2020-12/schema" },
  { type: "strng" },
  { type: [] },
  { type: ["string", "string"] },
  { type: ["string", "invalid"] },
  { enum: [] },
  {
    enum: [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ],
  },
  { title: 1 },
  { description: false },
  { minimum: "1" },
  { maximum: null },
  { exclusiveMinimum: true },
  { exclusiveMaximum: false },
  { multipleOf: 0.1 },
  { minLength: -1 },
  { maxLength: 0.5 },
  { pattern: 1 },
  { pattern: "[" },
  { pattern: "^(\\w+)-\\1$" },
  { pattern: "^(ab){1,2048}$" },
  { pattern: "^.{0,100000}$" },
  { propertyNames: { pattern: "^(\\w+)-\\1$" } },
  { minItems: -1 },
  { maxItems: 0.5 },
  { uniqueItems: true },
  { items: [] },
  { prefixItems: [] },
  { prefixItems: [1] },
  { contains: null },
  { minContains: 1 },
  { maxContains: 1 },
  { minProperties: -1 },
  { maxProperties: 0.5 },
  { properties: [] },
  { properties: { x: { unknown: true } } },
  { patternProperties: { "^s_": true } },
  { propertyNames: { pattern: "[" } },
  { propertyNames: 1 },
  { required: ["a", "a"] },
  { required: [1] },
  { additionalProperties: "false" },
  { dependentSchemas: { card: { required: ["address"] } } },
  { dependentRequired: { id: [] } },
  { const: {} },
  { const: [] },
  { enum: ["open", {}] },
  { enum: [[]] },
  { required: ["constructor"] },
  { properties: { toString: { type: "string" } } },
  { allOf: [{ properties: { value: { const: [] } } }] },
  { allOf: [] },
  { anyOf: [1] },
  { oneOf: [] },
  { not: 1 },
  { if: 1 },
  // oxlint-disable-next-line unicorn/no-thenable
  { then: 1 },
  { else: 1 },
  { allOf: [{ properties: { x: { pattern: "[" } } }] },
];

it.each(invalid)("rejects malformed or unsupported constraints at setup: %j", (schema) => {
  expect(() =>
    parseToolStubs([
      { id: "bad", tool: "lookup", match: { value: schema }, outcome: { response: null } },
    ]),
  ).toThrow();
});

it("rejects tool stub constraints whose aggregate regex patterns exceed the schema-wide budget", () => {
  const properties: Record<string, JsonObject> = {};
  for (let i = 0; i < 12; i += 1) {
    properties[`k${String(i)}`] = { pattern: `(a{2}){3000}x${String(i)}`, type: "string" };
  }
  expect(() =>
    parseToolStubs([
      {
        id: "heavy",
        tool: "lookup",
        match: { value: { properties, type: "object" } },
        outcome: { response: null },
      },
    ]),
  ).toThrow(/complexity limit/);

  const repeated: Record<string, JsonObject> = {};
  for (let i = 0; i < 600; i += 1) {
    repeated[`k${String(i)}`] = { pattern: "^[a-z]{1,8}$", type: "string" };
  }
  expect(() =>
    parseToolStubs([
      {
        id: "reused",
        tool: "lookup",
        match: { value: { properties: repeated, type: "object" } },
        outcome: { response: null },
      },
    ]),
  ).not.toThrow();
});
