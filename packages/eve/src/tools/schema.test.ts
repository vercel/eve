import { asSchema, jsonSchema, TypeValidationError } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { z as z3 } from "zod/v3";

import {
  JsonSchemaValidationLimitError,
  createJsonSchemaValidator,
} from "#tools/json-schema-validator.js";
import {
  UNSPECIFIED_INPUT_SCHEMA,
  defineJsonSchema,
  isToolSchema,
  resolveModelSchema,
  serializeInputSchema,
  serializeOutputSchema,
  toInputSchema,
  toModelSchema,
  toOutputSchema,
} from "#tools/schema.js";
import { serializeModelInputSchema } from "#tools/schema.js";
import { callableJsonSchema } from "#testing/callable-schema.js";

const AI_SDK_SCHEMA = Symbol.for("vercel.ai.schema");

function validate(schema: object, value: unknown) {
  const result = (schema as ReturnType<typeof defineJsonSchema>)["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("Expected synchronous validation.");
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("defineJsonSchema", () => {
  it("validates values against the JSON Schema", () => {
    const schema = defineJsonSchema({
      additionalProperties: false,
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
      type: "object",
    });

    expect(validate(schema, {})).toEqual({
      issues: [{ message: 'Instance does not have required property "prompt".' }],
    });
    expect(validate(schema, { prompt: 42 })).toEqual({
      issues: [
        { message: 'Instance type "number" is invalid. Expected "string".', path: ["prompt"] },
      ],
    });
    expect(validate(schema, { extra: true, prompt: "Choose." })).toHaveProperty("issues");
    expect(validate(schema, { prompt: "Choose." })).toEqual({ value: { prompt: "Choose." } });
  });

  it("advertises the source schema verbatim through fresh copies", () => {
    const source = {
      anyOf: [{ required: ["page_id"] }, { required: ["data_source_id"] }],
      properties: {
        data_source_id: { type: "string" },
        page_id: { format: "uuid", type: "string" },
      },
      type: "object",
    };
    const schema = defineJsonSchema(source);
    const emitted = serializeInputSchema(schema) as Record<string, unknown>;

    expect(emitted).toEqual(source);
    expect(emitted).not.toBe(source);
    (emitted as { type: string }).type = "mutated";
    expect(serializeOutputSchema(schema)).toEqual(source);
  });

  it("enforces composition keywords that tool servers commonly emit", () => {
    const schema = defineJsonSchema({
      properties: {
        pages: {
          items: {
            anyOf: [{ required: ["page_id"] }, { required: ["title"] }],
            properties: { page_id: { type: "string" }, title: { type: "string" } },
            type: "object",
          },
          type: "array",
        },
        properties: {
          additionalProperties: { type: ["string", "number", "null"] },
          type: "object",
        },
        target: {
          allOf: [
            { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
            { properties: { kind: { enum: ["page", "database"] } }, type: "object" },
          ],
        },
        variant: {
          oneOf: [
            { properties: { mode: { const: "a" } }, required: ["mode"], type: "object" },
            { properties: { mode: { const: "b" } }, required: ["mode"], type: "object" },
          ],
        },
      },
      patternProperties: { "^x-": { type: "string" } },
      type: "object",
    });

    expect(
      validate(schema, {
        pages: [{ page_id: "1f2e3d4c5b6a79881f2e3d4c5b6a7988" }, { title: "Notes" }],
        properties: { Owner: "Bob", Points: 3, Status: null },
        target: { id: "db-1", kind: "database" },
        variant: { mode: "b" },
        "x-trace": "abc",
      }),
    ).toHaveProperty("value");
    expect(validate(schema, { pages: [{}] })).toHaveProperty("issues");
    expect(validate(schema, { properties: { Owner: {} } })).toHaveProperty("issues");
    expect(validate(schema, { target: { kind: "page" } })).toHaveProperty("issues");
    expect(validate(schema, { variant: { mode: "c" } })).toHaveProperty("issues");
    expect(validate(schema, { "x-trace": 1 })).toHaveProperty("issues");
  });

  it("resolves $defs, definitions, and inline JSON Pointer references", () => {
    const schema = defineJsonSchema({
      $defs: { item: { type: "string" } },
      definitions: { count: { type: "integer" } },
      properties: {
        count: { $ref: "#/definitions/count" },
        item: { $ref: "#/$defs/item" },
        same: { $ref: "#/properties/item" },
      },
      type: "object",
    });

    expect(validate(schema, { count: 1, item: "ok", same: "ok" })).toHaveProperty("value");
    expect(validate(schema, { item: 42 })).toHaveProperty("issues");
    expect(validate(schema, { count: 1.5 })).toHaveProperty("issues");
    expect(validate(schema, { same: 42 })).toHaveProperty("issues");
  });

  it("treats format as an annotation", () => {
    const schema = defineJsonSchema({
      properties: { page_id: { format: "uuid", type: "string" } },
      type: "object",
    });

    expect(validate(schema, { page_id: "1f2e3d4c5b6a79881f2e3d4c5b6a7988" })).toHaveProperty(
      "value",
    );
    expect(serializeInputSchema(schema)).toEqual({
      properties: { page_id: { format: "uuid", type: "string" } },
      type: "object",
    });
  });

  const PROBE = { format: "uuid", maxLength: 3 };
  it.each([
    ["additionalItems", { additionalItems: PROBE, items: [true] }, (v: string) => [0, v]],
    ["additionalProperties", { additionalProperties: PROBE }, (v: string) => ({ a: v })],
    ["allOf", { allOf: [PROBE] }, (v: string) => v],
    ["anyOf", { anyOf: [PROBE] }, (v: string) => v],
    ["contains", { contains: PROBE }, (v: string) => [v]],
    ["$defs", { $defs: { id: PROBE }, $ref: "#/$defs/id" }, (v: string) => v],
    ["definitions", { $ref: "#/definitions/id", definitions: { id: PROBE } }, (v: string) => v],
    [
      "dependencies",
      { dependencies: { a: { properties: { b: PROBE } } } },
      (v: string) => ({ a: 1, b: v }),
    ],
    [
      "dependentSchemas",
      { dependentSchemas: { a: { properties: { b: PROBE } } } },
      (v: string) => ({ a: 1, b: v }),
    ],
    ["else", { else: PROBE, if: false }, (v: string) => v],
    // eslint-disable-next-line unicorn/no-thenable -- `then` is a JSON Schema keyword here
    ["if", { else: false, if: PROBE, then: true }, (v: string) => v],
    ["items", { items: PROBE }, (v: string) => [v]],
    ["items (tuple)", { items: [PROBE] }, (v: string) => [v]],
    ["not", { not: { not: PROBE } }, (v: string) => v],
    ["oneOf", { oneOf: [PROBE] }, (v: string) => v],
    ["patternProperties", { patternProperties: { "^a": PROBE } }, (v: string) => ({ a: v })],
    ["prefixItems", { prefixItems: [PROBE] }, (v: string) => [v]],
    ["properties", { properties: { a: PROBE } }, (v: string) => ({ a: v })],
    ["propertyNames", { propertyNames: PROBE }, (v: string) => ({ [v]: 1 })],
    // eslint-disable-next-line unicorn/no-thenable -- `then` is a JSON Schema keyword here
    ["then", { if: true, then: PROBE }, (v: string) => v],
    ["unevaluatedItems", { unevaluatedItems: PROBE }, (v: string) => [v]],
    ["unevaluatedProperties", { unevaluatedProperties: PROBE }, (v: string) => ({ a: v })],
  ])("treats format as an annotation under %s", (_keyword, source, instance) => {
    const schema = defineJsonSchema(source);

    expect(validate(schema, instance("x"))).toHaveProperty("value");
    expect(validate(schema, instance("long"))).toHaveProperty("issues");
  });

  it("reads draft-04 boolean exclusive bounds", () => {
    const source = {
      properties: {
        percent: {
          exclusiveMaximum: true,
          exclusiveMinimum: true,
          maximum: 100,
          minimum: 0,
          type: "number",
        },
        ratio: { exclusiveMaximum: false, maximum: 1, type: "number" },
      },
      type: "object",
    };
    const schema = defineJsonSchema(source);

    expect(validate(schema, { percent: 50, ratio: 1 })).toHaveProperty("value");
    expect(validate(schema, { percent: 100 })).toHaveProperty("issues");
    expect(validate(schema, { percent: 0 })).toHaveProperty("issues");
    expect(validate(schema, { ratio: 1.5 })).toHaveProperty("issues");
    expect(serializeInputSchema(schema)).toEqual(source);
  });

  it("reports unrecognized keys and every failure at once", () => {
    const schema = defineJsonSchema({
      $defs: { count: { type: "integer" } },
      additionalProperties: false,
      properties: {
        command: { type: "string" },
        count: { $ref: "#/$defs/count" },
        options: {
          additionalProperties: false,
          properties: { depth: { type: "integer" } },
          type: "object",
        },
      },
      required: ["command"],
      type: "object",
    });

    expect(validate(schema, { command: "ls", cwd: "/" })).toEqual({
      issues: [{ message: 'Unrecognized key: "cwd"' }],
    });
    expect(validate(schema, { command: 1, count: "2", cwd: "/" })).toEqual({
      issues: [
        { message: 'Instance type "number" is invalid. Expected "string".', path: ["command"] },
        { message: 'Instance type "string" is invalid. Expected "integer".', path: ["count"] },
        { message: 'Unrecognized key: "cwd"' },
      ],
    });
    expect(validate(schema, { command: "ls", options: { color: true, depth: "deep" } })).toEqual({
      issues: [
        {
          message: 'Instance type "string" is invalid. Expected "integer".',
          path: ["options", "depth"],
        },
        { message: 'Unrecognized key: "color"', path: ["options"] },
      ],
    });
  });

  it("enforces draft-07 property-list dependencies", () => {
    const schema = defineJsonSchema({ dependencies: { card: ["billing_address"] } });

    expect(validate(schema, { billing_address: "1 Main St", card: "4242" })).toHaveProperty(
      "value",
    );
    expect(validate(schema, { card: "4242" })).toHaveProperty("issues");
  });

  it("fills omitted properties with their defaults after validation", () => {
    const schema = defineJsonSchema({
      $defs: { depth: { default: 2, type: "integer" } },
      properties: {
        filter: { properties: { depth: { $ref: "#/$defs/depth" } }, type: "object" },
        limit: { default: 10, type: "integer" },
        query: { default: null, type: "string" },
        rows: {
          items: { properties: { n: { default: 1, type: "integer" } }, type: "object" },
          type: "array",
        },
        tags: { default: ["a"], type: "array" },
        variant: { anyOf: [{ properties: { mode: { default: "a" } }, type: "object" }] },
      },
      type: "object",
    });
    const input = { filter: {}, rows: [{}, { n: 5 }], variant: {} };

    expect(validate(schema, input)).toEqual({
      value: {
        filter: { depth: 2 },
        limit: 10,
        query: null,
        rows: [{ n: 1 }, { n: 5 }],
        tags: ["a"],
        variant: {},
      },
    });
    expect(input).toEqual({ filter: {}, rows: [{}, { n: 5 }], variant: {} });
    expect(validate(schema, { limit: 3, query: "open" })).toEqual({
      value: { limit: 3, query: "open", tags: ["a"] },
    });
    expect(validate(schema, { limit: "3" })).toHaveProperty("issues");

    const first = validate(schema, {}) as { value: { tags: string[] } };
    first.value.tags.push("b");
    expect(validate(schema, {})).toHaveProperty("value.tags", ["a"]);
  });

  it("reports only the deepest failure of each chain with its path", () => {
    const schema = defineJsonSchema({
      properties: {
        pages: {
          items: { properties: { "a/b": { type: "string" } }, type: "object" },
          type: "array",
        },
      },
      type: "object",
    });

    expect(validate(schema, { pages: [{ "a/b": 1 }] })).toEqual({
      issues: [
        {
          message: 'Instance type "number" is invalid. Expected "string".',
          path: ["pages", "0", "a/b"],
        },
      ],
    });
  });

  it.each([
    ["an unknown type name", { properties: { value: { type: "any" } }, type: "object" }],
    ["a non-array enum", { properties: { state: { enum: "open" } }, type: "object" }],
    ["an invalid pattern", { properties: { id: { pattern: "(?i)abc", type: "string" } } }],
    ["an invalid pattern property", { patternProperties: { "(?i)x": { type: "string" } } }],
    [
      "an invalid pattern under dependencies",
      { dependencies: { a: { properties: { id: { pattern: "(?i)abc" } } } } },
    ],
    ["a non-array required", { required: "id", type: "object" }],
    ["an unresolvable reference", { properties: { a: { $ref: "https://example.com/a.json" } } }],
  ])("advertises %s but passes values through unvalidated", (_label, source) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const schema = defineJsonSchema(source);

    expect(serializeInputSchema(schema)).toEqual(source);
    expect(validate(schema, { a: 1, id: 1, state: 1, value: 1, x: 1 })).toEqual({
      value: { a: 1, id: 1, state: 1, value: 1, x: 1 },
    });
    expect(validate(schema, { a: 2 })).toEqual({ value: { a: 2 } });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("runs the extra check only after the JSON Schema accepts a value", () => {
    const check = vi.fn((value: { readonly labels: readonly string[] }) =>
      new Set(value.labels).size === value.labels.length ? undefined : "Labels must be unique.",
    );
    const schema = defineJsonSchema(
      { properties: { labels: { items: { type: "string" }, type: "array" } }, type: "object" },
      check,
    );

    expect(validate(schema, { labels: ["a", "b"] })).toEqual({ value: { labels: ["a", "b"] } });
    expect(validate(schema, { labels: ["a", "a"] })).toEqual({
      issues: [{ message: "Labels must be unique." }],
    });
    expect(validate(schema, { labels: [1] })).toHaveProperty("issues");
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not mutate the source while validating", () => {
    const source = {
      properties: { id: { format: "uuid", type: "string" } },
      type: "object",
    };
    const snapshot = structuredClone(source);
    const schema = defineJsonSchema(source);

    validate(schema, { id: "x" });

    expect(source).toEqual(snapshot);
    expect(Object.getOwnPropertyNames(source)).toEqual(Object.getOwnPropertyNames(snapshot));
  });

  it("enforces numeric, string, array, object, and recursive $ref constraints", () => {
    const schema = defineJsonSchema({
      $defs: {
        node: {
          properties: {
            child: { $ref: "#/$defs/node" },
            name: { maxLength: 3, minLength: 1, pattern: "^[a-z\\p{Emoji}]+$", type: "string" },
          },
          required: ["name"],
          type: "object",
        },
      },
      properties: {
        count: { exclusiveMaximum: 10, exclusiveMinimum: 0, multipleOf: 2, type: "number" },
        meta: { maxProperties: 2, minProperties: 1, type: "object" },
        pair: {
          items: { type: "boolean" },
          maxItems: 3,
          minItems: 2,
          prefixItems: [{ type: "string" }, { type: "integer" }],
          type: "array",
          uniqueItems: true,
        },
        step: { multipleOf: 0.1, type: "number" },
        tree: { $ref: "#/$defs/node" },
      },
      type: "object",
    });

    expect(
      validate(schema, {
        count: 4,
        meta: { a: 1 },
        pair: ["x", 2, true],
        step: 0.3,
        tree: { child: { name: "a😀" }, name: "ab" },
      }),
    ).toHaveProperty("value");
    expect(validate(schema, { count: 0 })).toHaveProperty("issues");
    expect(validate(schema, { count: 10 })).toHaveProperty("issues");
    expect(validate(schema, { count: 3 })).toHaveProperty("issues");
    expect(validate(schema, { meta: {} })).toHaveProperty("issues");
    expect(validate(schema, { meta: { a: 1, b: 2, c: 3 } })).toHaveProperty("issues");
    expect(validate(schema, { pair: ["x"] })).toHaveProperty("issues");
    expect(validate(schema, { pair: ["x", 2, true, false] })).toHaveProperty("issues");
    expect(validate(schema, { pair: ["x", 2, "bad"] })).toHaveProperty("issues");
    expect(validate(schema, { pair: ["x", "x"] })).toHaveProperty("issues");
    expect(validate(schema, { step: 0.35 })).toHaveProperty("issues");
    expect(validate(schema, { tree: { name: "abcd" } })).toHaveProperty("issues");
    expect(validate(schema, { tree: { name: "ABC" } })).toHaveProperty("issues");
    expect(validate(schema, { tree: { child: {}, name: "ok" } })).toHaveProperty("issues");
  });

  it("enforces dependentRequired, unevaluatedProperties, and unevaluatedItems across combinators", () => {
    const schema = defineJsonSchema({
      allOf: [
        { properties: { a: { type: "string" } }, type: "object" },
        { properties: { b: { type: "number" } }, type: "object" },
      ],
      dependentRequired: { a: ["b"] },
      unevaluatedProperties: false,
    });

    expect(validate(schema, { a: "x", b: 1 })).toHaveProperty("value");
    expect(validate(schema, { a: "x" })).toHaveProperty("issues");
    expect(validate(schema, { a: "x", b: 1, extra: true })).toEqual({
      issues: [{ message: 'Unrecognized key: "extra"' }],
    });

    const tupleSchema = defineJsonSchema({
      prefixItems: [{ type: "string" }],
      type: "array",
      unevaluatedItems: { type: "integer" },
    });
    expect(validate(tupleSchema, ["ok", 1, 2])).toHaveProperty("value");
    expect(validate(tupleSchema, ["ok", "bad"])).toHaveProperty("issues");
  });
});

describe("toModelSchema", () => {
  it("lowers Standard Schemas onto AI SDK schemas the AI SDK uses as-is", async () => {
    const sources = [
      defineJsonSchema({ properties: { city: { type: "string" } }, type: "object" }),
      z.strictObject({ city: z.string() }),
    ];

    for (const source of sources) {
      const modelSchema = toModelSchema(source, "input") as object;

      expect(Reflect.get(modelSchema, AI_SDK_SCHEMA)).toBe(true);
      expect("~standard" in modelSchema).toBe(false);
      expect("_zod" in modelSchema).toBe(false);
      expect(asSchema(modelSchema as Parameters<typeof asSchema>[0])).toBe(modelSchema);
      await expect(asSchema(modelSchema as never).validate?.({ city: "Paris" })).resolves.toEqual({
        success: true,
        value: { city: "Paris" },
      });
    }
  });

  it("emits library schemas as the AI SDK would and plain JSON Schema as written", async () => {
    const zodSchema = z.object({ city: z.string(), units: z.object({ system: z.string() }) });
    const jsonSource = { properties: { city: { type: "string" } }, type: "object" };
    const { $schema: _version, ...aiSdkJsonSchema } = await asSchema(zodSchema).jsonSchema;

    expect(await asSchema(toModelSchema(zodSchema, "input")).jsonSchema).toEqual(aiSdkJsonSchema);
    expect(aiSdkJsonSchema).toMatchObject({
      additionalProperties: false,
      properties: { units: { additionalProperties: false } },
    });
    expect(await asSchema(toModelSchema(defineJsonSchema(jsonSource), "input")).jsonSchema).toEqual(
      jsonSource,
    );
    expect(serializeModelInputSchema(zodSchema)).toEqual(aiSdkJsonSchema);
    expect(serializeModelInputSchema(jsonSource)).toEqual(jsonSource);
    expect(serializeModelInputSchema(null)).toBeNull();
  });

  it("emits the requested direction of a transforming schema", async () => {
    const schema = z.strictObject({
      count: z
        .string()
        .transform((value) => Number.parseInt(value, 10))
        .pipe(z.number().int()),
    });

    expect(await asSchema(toModelSchema(schema, "output")).jsonSchema).toMatchObject({
      properties: { count: expect.objectContaining({ type: "integer" }) },
    });
    await expect(
      asSchema(toModelSchema(schema, "input")).validate?.({ count: "7" }),
    ).resolves.toEqual({ success: true, value: { count: 7 } });
  });

  it("reports validation failures as AI SDK type validation errors with the issues", async () => {
    const schema = toModelSchema(
      defineJsonSchema({ properties: { city: { type: "string" } }, type: "object" }),
      "input",
    );

    const result = await asSchema(schema).validate?.({ city: 1 });

    expect(result).toMatchObject({ success: false });
    const error = (result as { readonly error: unknown }).error;
    expect(TypeValidationError.isInstance(error)).toBe(true);
    expect((error as TypeValidationError).cause).toEqual([
      { message: 'Instance type "number" is invalid. Expected "string".', path: ["city"] },
    ]);
  });

  it("treats a callable Standard Schema as a live model validator, not a lazy AI SDK schema", async () => {
    const lowered = toModelSchema(callableJsonSchema({ type: "string" }), "input");
    const model = asSchema(lowered);

    expect("~standard" in lowered).toBe(false);
    expect(await model.jsonSchema).toEqual({ type: "string" });
    await expect(model.validate?.("ok")).resolves.toEqual({ success: true, value: "ok" });
    await expect(model.validate?.(1)).resolves.toMatchObject({ success: false });
  });

  it("passes AI SDK-native and absent schemas through", () => {
    const native = jsonSchema({ type: "object" });
    const lazy = () => native;

    expect(toModelSchema(native, "input")).toBe(native);
    expect(toModelSchema(lazy, "input")).toBe(lazy);
    expect(toModelSchema(undefined, "output")).toBeUndefined();
  });

  it("reuses the lowered model schema across calls for the same source and direction", async () => {
    const emitInput = vi.fn(() => ({ properties: { query: { type: "string" } }, type: "object" }));
    const source = {
      "~standard": {
        jsonSchema: { input: emitInput, output: () => ({ type: "object" }) },
        validate: (value: unknown) => ({ value }),
        vendor: "test",
        version: 1 as const,
      },
    };

    const first = toModelSchema(source, "input");
    const second = toModelSchema(source, "input");
    const output = toModelSchema(source, "output");

    expect(second).toBe(first);
    expect(output).not.toBe(first);
    expect(await asSchema(first).jsonSchema).toEqual(await asSchema(second).jsonSchema);
    expect(emitInput).toHaveBeenCalledTimes(1);
  });

  it("resolves Standard, async, AI SDK, and lazy schemas for validation without asSchema", async () => {
    const asyncStandard = {
      "~standard": {
        jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) },
        validate: async (value: unknown) =>
          typeof (value as { readonly count?: unknown })?.count === "number"
            ? { value }
            : { issues: [{ message: "count must be a number", path: ["count"] }] },
        vendor: "async-test",
        version: 1 as const,
      },
    };
    const native = jsonSchema({ type: "object" });

    await expect(
      resolveModelSchema(asyncStandard, "input")?.validate?.({ count: 3 }),
    ).resolves.toEqual({ success: true, value: { count: 3 } });
    await expect(
      resolveModelSchema(asyncStandard, "input")?.validate?.({ count: "bad" }),
    ).resolves.toMatchObject({ success: false });
    expect(resolveModelSchema(native, "input")).toBe(native);
    expect(resolveModelSchema(() => native, "input")).toBe(native);
    await expect(
      resolveModelSchema(() => asyncStandard as never, "input")?.validate?.({ count: 7 }),
    ).resolves.toEqual({ success: true, value: { count: 7 } });
    expect(resolveModelSchema(undefined, "input")).toBeUndefined();
    expect(() => resolveModelSchema({ type: "object" } as never, "input")).toThrow(TypeError);
  });
});

describe("tool schema conversion", () => {
  it("resolves plain JSON Schema into a validating schema", () => {
    const schema = toInputSchema({ items: { type: "string" }, maxItems: 1, type: "array" });

    expect(isToolSchema(schema)).toBe(true);
    expect(validate(schema, ["one", "too many"])).toHaveProperty("issues");
  });

  it("preserves a live validated schema", () => {
    for (const schema of [
      z.object({ prompt: z.string() }),
      callableJsonSchema({ type: "string" }),
    ]) {
      expect(toInputSchema(schema)).toBe(schema);
      expect(toOutputSchema(schema)).toBe(schema);
    }
  });

  it("serializes both directions of a callable Standard Schema", () => {
    const schema = callableJsonSchema({ type: "string" });

    expect(serializeInputSchema(schema)).toEqual({ type: "string" });
    expect(serializeOutputSchema(schema)).toEqual({ type: "string" });
  });

  it("passes null and undefined through every conversion", () => {
    expect(toInputSchema(null)).toBeNull();
    expect(toInputSchema(undefined)).toBeUndefined();
    expect(toOutputSchema(undefined)).toBeUndefined();
    expect(serializeInputSchema(null)).toBeNull();
    expect(serializeInputSchema(undefined)).toBeUndefined();
    expect(serializeOutputSchema(undefined)).toBeUndefined();
  });

  it("serializes a live schema to canonical JSON Schema data", () => {
    const schema = z.strictObject({ prompt: z.string() });

    expect(serializeInputSchema(schema)).toEqual({
      additionalProperties: false,
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
      type: "object",
    });
  });

  it("rejects a Zod 3 input schema with an actionable error", () => {
    expect(() => serializeInputSchema(z3.object({ city: z3.string() }))).toThrow(
      "Zod 3 does not support Standard JSON Schema conversion. Upgrade to Zod 4 or provide a plain JSON Schema object.",
    );
  });

  it("rejects a Zod 3 output schema with an actionable error", () => {
    expect(() => serializeOutputSchema(z3.object({ city: z3.string() }))).toThrow(
      "Zod 3 cannot emit an output JSON Schema. Upgrade to Zod 4 or provide a plain JSON Schema object.",
    );
  });

  it("explains when a Standard Schema cannot emit JSON Schema", () => {
    const schema = {
      "~standard": {
        validate: (value: unknown) => ({ value }),
        vendor: "example",
        version: 1 as const,
      },
    };

    expect(() => serializeInputSchema(schema)).toThrow(
      'Standard Schema vendor "example" does not support JSON Schema conversion. Provide a Standard Schema implementation with JSON Schema conversion or a plain JSON Schema object.',
    );
  });

  it("strips the $schema version key from serialized data", () => {
    expect(
      serializeInputSchema({
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
      }),
    ).toEqual({ type: "object" });
  });

  it("serializes each direction of a transforming schema", () => {
    const schema = z.strictObject({
      count: z
        .string()
        .transform((value) => Number.parseInt(value, 10))
        .pipe(z.number().int()),
    });

    expect(serializeInputSchema(schema)).toMatchObject({
      properties: { count: { type: "string" } },
    });
    expect(serializeOutputSchema(schema)).toMatchObject({
      properties: { count: expect.objectContaining({ type: "integer" }) },
    });
  });

  it("identifies validating JSON-Schema-capable values", () => {
    expect(isToolSchema(z.object({}))).toBe(true);
    expect(isToolSchema(UNSPECIFIED_INPUT_SCHEMA)).toBe(true);
    expect(isToolSchema({ type: "object" })).toBe(false);
    expect(isToolSchema(null)).toBe(false);
  });

  it("caches Standard Schema JSON emission per schema instance while returning fresh copies", () => {
    let calls = 0;
    const schema = {
      "~standard": {
        jsonSchema: {
          input: () => {
            calls += 1;
            return { properties: { q: { type: "string" } }, type: "object" };
          },
          output: () => ({ type: "string" }),
        },
        validate: (value: unknown) => ({ value }),
        vendor: "test",
        version: 1 as const,
      },
    };

    const first = serializeInputSchema(schema) as Record<string, unknown>;
    first.type = "mutated";
    const second = serializeInputSchema(schema);

    expect(calls).toBe(1);
    expect(second).toEqual({ properties: { q: { type: "string" } }, type: "object" });
  });

  it("accepts any input via UNSPECIFIED_INPUT_SCHEMA", () => {
    expect(validate(UNSPECIFIED_INPUT_SCHEMA, {})).toEqual({ value: {} });
    expect(validate(UNSPECIFIED_INPUT_SCHEMA, { extra: true })).toEqual({
      value: { extra: true },
    });
  });

  it("rejects recursive inputs nested past the maximum validation depth instead of silently passing", () => {
    const schema = defineJsonSchema({
      $defs: {
        node: {
          additionalProperties: false,
          properties: {
            child: { $ref: "#/$defs/node" },
            kind: { enum: ["ok"] },
          },
          required: ["kind"],
          type: "object",
        },
      },
      $ref: "#/$defs/node",
    });

    let deep: Record<string, unknown> = { kind: "INVALID" };
    for (let i = 0; i < 70; i += 1) {
      deep = { child: deep, kind: "ok" };
    }
    const result = validate(schema, deep);
    expect("issues" in result && result.issues !== undefined && result.issues.length > 0).toBe(
      true,
    );

    const negated = defineJsonSchema({
      $defs: {
        node: {
          properties: { child: { $ref: "#/$defs/node" }, kind: { enum: ["ok"] } },
          required: ["kind"],
          type: "object",
        },
      },
      not: { $ref: "#/$defs/node" },
    });
    const negResult = validate(negated, deep);
    expect(
      "issues" in negResult && negResult.issues !== undefined && negResult.issues.length > 0,
    ).toBe(true);
  });

  it("resolves local $anchor refs and surfaces branch issues for failed anyOf schemas", () => {
    const anchored = defineJsonSchema({
      $defs: {
        item: {
          $anchor: "itemAnchor",
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      },
      $ref: "#itemAnchor",
    });
    expect(validate(anchored, { id: "a1" })).toEqual({ value: { id: "a1" } });
    const badAnchored = validate(anchored, {});
    expect("issues" in badAnchored && badAnchored.issues?.[0]?.message).toContain('"id"');

    const union = defineJsonSchema({
      anyOf: [
        { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        { properties: { slug: { type: "string" } }, required: ["slug"], type: "object" },
      ],
    });
    const badUnion = validate(union, {});
    expect("issues" in badUnion && badUnion.issues?.[0]?.message).toContain('"id"');

    const bundledResource = defineJsonSchema({
      $defs: {
        nested: {
          $defs: { inner: { type: "string" } },
          $id: "https://example.com/nested",
          properties: { value: { $ref: "#/$defs/inner" } },
          required: ["value"],
          type: "object",
        },
        x: { type: "string" },
      },
      $id: "https://example.com/schema",
      properties: {
        nested: { $ref: "https://example.com/nested" },
        top: { $ref: "https://example.com/schema#/$defs/x" },
      },
      required: ["top", "nested"],
      type: "object",
    });
    expect(validate(bundledResource, { nested: { value: "ok" }, top: "hi" })).toEqual({
      value: { nested: { value: "ok" }, top: "hi" },
    });
    const badResource = validate(bundledResource, { nested: { value: 123 }, top: 456 });
    expect(
      "issues" in badResource && badResource.issues !== undefined && badResource.issues.length > 0,
    ).toBe(true);

    const largeUnion = defineJsonSchema({
      anyOf: [{ items: { type: "string" }, type: "array" }],
    });
    const hugeInvalid = Array.from({ length: 150_000 }, () => 1);
    const badHuge = validate(largeUnion, hugeInvalid);
    expect("issues" in badHuge && badHuge.issues !== undefined && badHuge.issues.length > 0).toBe(
      true,
    );
  });

  it("evaluates backtracking-prone pattern, patternProperties, and propertyNames in linear time", () => {
    const nearMatch = `${"a".repeat(50)}!`;
    const exactMatch = "a".repeat(50);

    for (const pattern of ["^(a+)+$", "^(a*)*$", "^([a-z]+)+$", "^(a|aa)+$", "^a*a*a*a*a*a*b$"]) {
      const schema = defineJsonSchema({ pattern, type: "string" });
      expect(validate(schema, nearMatch)).toEqual({
        issues: [{ message: "Invalid pattern." }],
      });
      if (pattern !== "^a*a*a*a*a*a*b$") {
        expect(validate(schema, exactMatch)).toEqual({ value: exactMatch });
      }
    }

    const counted = defineJsonSchema({ pattern: "^(a?){30}a{30}$", type: "string" });
    expect(validate(counted, "a".repeat(30))).toEqual({ value: "a".repeat(30) });
    expect(validate(counted, "a".repeat(29))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const objectSchema = defineJsonSchema({
      additionalProperties: false,
      patternProperties: { "^(a+)+$": { type: "number" } },
      propertyNames: { pattern: "^(a|aa)+$" },
      type: "object",
    });
    expect(validate(objectSchema, { [exactMatch]: 1 })).toEqual({ value: { [exactMatch]: 1 } });
    expect(validate(objectSchema, { [nearMatch]: 1 })).toHaveProperty("issues");
  });

  it("supports ECMA-262 Unicode patterns including lookarounds, inline modifiers, and escapes", () => {
    const repoSchema = defineJsonSchema({
      pattern: "^[A-Za-z0-9_-]+\\/(?!\\.{1,2}$)[A-Za-z0-9._-]+$",
      type: "string",
    });
    expect(validate(repoSchema, "vercel/eve")).toEqual({ value: "vercel/eve" });
    expect(validate(repoSchema, "vercel/..a")).toEqual({ value: "vercel/..a" });
    expect(validate(repoSchema, "vercel/.")).toHaveProperty("issues");
    expect(validate(repoSchema, "vercel/..")).toHaveProperty("issues");

    const lookbehindSchema = defineJsonSchema({ pattern: "(?<=^foo)bar", type: "string" });
    expect(validate(lookbehindSchema, "foobar")).toEqual({ value: "foobar" });
    expect(validate(lookbehindSchema, "xfoobar")).toHaveProperty("issues");

    const unanchoredLookbehind = defineJsonSchema({ pattern: "(?<=a)b", type: "string" });
    const longLookbehindMatch = `${"c".repeat(2_000)}ab`;
    expect(validate(unanchoredLookbehind, longLookbehindMatch)).toEqual({
      value: longLookbehindMatch,
    });
    const negLookbehind = defineJsonSchema({ pattern: "(?<![a-z])x", type: "string" });
    expect(validate(negLookbehind, `${"a".repeat(2_000)}x`)).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const unanchoredLookahead = defineJsonSchema({ pattern: "(?=.*x)y", type: "string" });
    expect(validate(unanchoredLookahead, "a".repeat(2_000))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });
    const longLookaheadMatch = `${"a".repeat(2_000)}yx`;
    expect(validate(unanchoredLookahead, longLookaheadMatch)).toEqual({
      value: longLookaheadMatch,
    });

    const base64Schema = defineJsonSchema({ pattern: "^[A-Za-z0-9+/=]*$", type: "string" });
    const largeBase64 = "QUJD".repeat(50_000);
    expect(validate(base64Schema, largeBase64)).toEqual({ value: largeBase64 });

    const manyPatterned = defineJsonSchema({
      items: { pattern: "^[a-z]+$", type: "string" },
      type: "array",
    });
    const repeatedItems = Array.from({ length: 2_000 }, () => "a".repeat(100));
    expect(validate(manyPatterned, repeatedItems)).toEqual({ value: repeatedItems });

    const modifierSchema = defineJsonSchema({
      pattern: "(?i:a(?-i:b)c)",
      type: "string",
    });
    expect(validate(modifierSchema, "AbC")).toEqual({ value: "AbC" });
    expect(validate(modifierSchema, "ABC")).toHaveProperty("issues");

    const unicodeSchema = defineJsonSchema({
      pattern: "^\\uD83D\\uDE00\\b\\p{Letter}+$",
      type: "string",
    });
    expect(validate(unicodeSchema, "😀aβ")).toEqual({ value: "😀aβ" });
    expect(validate(unicodeSchema, "😀αβ")).toHaveProperty("issues");
    expect(validate(unicodeSchema, "😀12")).toHaveProperty("issues");

    for (const pattern of ["\\B", "(?<!\\b)", "(?=\\B)", "(?<=\\B)"]) {
      expect(validate(defineJsonSchema({ pattern, type: "string" }), "a😀b")).toEqual({
        value: "a😀b",
      });
    }
    expect(validate(defineJsonSchema({ not: { pattern: "\\B", type: "string" } }), "a😀b")).toEqual(
      {
        issues: [{ message: "Disallowed schema." }],
      },
    );
    expect(
      validate(defineJsonSchema({ pattern: "\\B(?=\\uDE00)", type: "string" }), "a😀b"),
    ).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const largeAllowlist = defineJsonSchema({ pattern: "^[a-z0-9]{1,2048}$", type: "string" });
    expect(validate(largeAllowlist, "abc")).toEqual({ value: "abc" });
    expect(validate(largeAllowlist, "a".repeat(2_048))).toEqual({ value: "a".repeat(2_048) });
    expect(validate(largeAllowlist, "a".repeat(2_049))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });
    expect(validate(largeAllowlist, "../forbidden!")).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const largeAny = defineJsonSchema({ pattern: "^.{0,5000}$", type: "string" });
    expect(validate(largeAny, "abc")).toEqual({ value: "abc" });
    expect(validate(largeAny, "😀".repeat(5_000))).toEqual({ value: "😀".repeat(5_000) });
    expect(validate(largeAny, "😀".repeat(5_001))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const minOnlyLarge = defineJsonSchema({ pattern: "^[a-z]{2048,}$", type: "string" });
    expect(validate(minOnlyLarge, "a".repeat(2_047))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });
    expect(validate(minOnlyLarge, "a".repeat(2_048))).toEqual({ value: "a".repeat(2_048) });

    const overlappingRepeat = defineJsonSchema({
      pattern: "^(?:a{2}|a{4})a{3,5}b$",
      type: "string",
    });
    expect(validate(overlappingRepeat, "aaaaaaaab")).toEqual({ value: "aaaaaaaab" });
    expect(validate(overlappingRepeat, "aaaaaaaaaab")).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const reversedRepeatLookahead = defineJsonSchema({
      pattern: "(?=[a-z]{2,4}$)abc",
      type: "string",
    });
    expect(validate(reversedRepeatLookahead, "123abc")).toEqual({ value: "123abc" });
    expect(validate(reversedRepeatLookahead, "123abcde")).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const repeatedLookahead = defineJsonSchema({
      pattern: "^(?:(?=.*x)a){50}x$",
      type: "string",
    });
    expect(validate(repeatedLookahead, `${"a".repeat(50)}x`)).toEqual({
      value: `${"a".repeat(50)}x`,
    });
    expect(validate(repeatedLookahead, "a".repeat(51))).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });

    const cachedLookahead = defineJsonSchema({
      pattern: "(?:(?=.*x)a){200}",
      type: "string",
    });
    const longNoX = "a".repeat(10_000);
    expect(validate(cachedLookahead, longNoX)).toEqual({
      issues: [{ message: "Invalid pattern." }],
    });
    expect(validate(cachedLookahead, `${longNoX}x`)).toEqual({ value: `${longNoX}x` });
  });

  it("enforces compile-time and runtime regex complexity budgets across combinators and negated schemas", () => {
    const budgetIssue = [{ message: "Schema validation exceeded maximum complexity budget." }];
    const stepPattern = "(a?){120}a{120}b";
    const heavy = "a".repeat(25_000);
    const compileLimitedPatterns = [
      "^(ab){1,2048}$",
      "^.{0,100000}$",
      "^(ab|cd){1,1500}$",
      `^a{0,${"9".repeat(310)}}$`,
      "a".repeat(5_000),
      `${"(".repeat(70)}a${")".repeat(70)}`,
    ];

    for (const pattern of compileLimitedPatterns) {
      const schema = defineJsonSchema({ pattern, type: "string" });
      expect(validate(schema, "abc")).toEqual({ issues: budgetIssue });
      expect(validate(schema, "../forbidden!")).toEqual({ issues: budgetIssue });

      const throwing = createJsonSchemaValidator({ pattern, type: "string" }, undefined, {
        failClosed: true,
        throwOnLimit: true,
      });
      expect(() => throwing("abc")).toThrow(JsonSchemaValidationLimitError);
    }

    const cappedAllowlist = "^(ab){1,2048}$";
    expect(
      validate(
        defineJsonSchema({ not: { pattern: cappedAllowlist, type: "string" } }),
        "../forbidden!",
      ),
    ).toEqual({ issues: budgetIssue });
    expect(
      validate(
        defineJsonSchema({
          anyOf: [{ pattern: cappedAllowlist, type: "string" }, { type: "null" }],
        }),
        "../forbidden!",
      ),
    ).toEqual({ issues: budgetIssue });
    expect(
      validate(
        defineJsonSchema({
          anyOf: [{ pattern: cappedAllowlist, type: "string" }, { type: "null" }],
        }),
        null,
      ),
    ).toEqual({ value: null });
    expect(
      validate(
        defineJsonSchema({
          additionalProperties: false,
          patternProperties: { [cappedAllowlist]: { type: "number" } },
          type: "object",
        }),
        { a: 1 },
      ),
    ).toEqual({ issues: budgetIssue });

    const stepBlowup = defineJsonSchema({ pattern: stepPattern, type: "string" });
    expect(validate(stepBlowup, heavy)).toEqual({ issues: budgetIssue });

    const negatedBlowup = defineJsonSchema({
      not: { pattern: stepPattern, type: "string" },
    });
    expect(validate(negatedBlowup, heavy)).toEqual({ issues: budgetIssue });

    const oneOfBlowup = defineJsonSchema({
      oneOf: [{ pattern: stepPattern, type: "string" }, { type: "number" }, { type: "boolean" }],
    });
    expect(validate(oneOfBlowup, heavy)).toEqual({ issues: budgetIssue });

    const notAnyOfBlowup = defineJsonSchema({
      not: {
        anyOf: [{ pattern: stepPattern, type: "string" }, { type: "number" }],
      },
    });
    expect(validate(notAnyOfBlowup, heavy)).toEqual({ issues: budgetIssue });

    const containsBlowup = defineJsonSchema({
      contains: { pattern: stepPattern, type: "string" },
      maxContains: 1,
      type: "array",
    });
    expect(validate(containsBlowup, [heavy, "b", "c"])).toEqual({
      issues: [{ message: "Schema validation exceeded maximum complexity budget.", path: ["0"] }],
    });

    const patternPropsBlowup = defineJsonSchema({
      additionalProperties: false,
      patternProperties: { [stepPattern]: { type: "number" } },
      type: "object",
    });
    expect(validate(patternPropsBlowup, { [heavy]: 1, b: 2 })).toEqual({ issues: budgetIssue });

    const throwingRegex = createJsonSchemaValidator(
      { pattern: stepPattern, type: "string" },
      undefined,
      { failClosed: true, throwOnLimit: true },
    );
    expect(() => throwingRegex(heavy)).toThrow(JsonSchemaValidationLimitError);
  });

  it("treats unsupported backreference patterns locally without disabling unrelated validation", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unsupportedPatterns = ["^(\\w+)-\\1$", "^(?<x>a+)\\k<x>+$"];
    for (const pattern of unsupportedPatterns) {
      const failClosed = createJsonSchemaValidator({ pattern, type: "string" }, undefined, {
        failClosed: true,
      });
      expect(failClosed(`${"a".repeat(40)}!`)).toEqual({
        issues: [{ message: "unsupported pattern" }],
      });

      const throwOnLimit = createJsonSchemaValidator({ pattern, type: "string" }, undefined, {
        failClosed: true,
        throwOnLimit: true,
      });
      expect(() => throwOnLimit("abc")).toThrow(JsonSchemaValidationLimitError);

      const passThroughSchema = defineJsonSchema({ pattern, type: "string" });
      expect(validate(passThroughSchema, "abc")).toEqual({ value: "abc" });
    }
    expect(warn).toHaveBeenCalledTimes(unsupportedPatterns.length);

    const backref = "^(\\w+)-\\1$";
    const countIssue = {
      issues: [
        { message: 'Instance type "string" is invalid. Expected "number".', path: ["count"] },
      ],
    };
    const base = {
      properties: { count: { type: "number" } },
      required: ["count"],
      type: "object",
    };

    const mixedSchema = defineJsonSchema({
      $defs: { unused: { pattern: "^(ab){1,2048}$", type: "string" } },
      properties: {
        count: { type: "number" },
        tag: { pattern: backref, type: "string" },
      },
      required: ["count"],
      type: "object",
    });
    expect(validate(mixedSchema, { count: "bad", tag: "a-a" })).toEqual(countIssue);
    expect(validate(mixedSchema, { count: 1 })).toEqual({ value: { count: 1 } });

    const nullableAnyOf = defineJsonSchema({
      ...base,
      properties: {
        ...base.properties,
        tag: { anyOf: [{ pattern: backref, type: "string" }, { type: "null" }] },
      },
    });
    expect(validate(nullableAnyOf, { count: "bad", tag: "a-a" })).toEqual(countIssue);
    expect(validate(nullableAnyOf, { count: 1, tag: "a-a" })).toEqual({
      value: { count: 1, tag: "a-a" },
    });
    expect(validate(nullableAnyOf, { count: 1, tag: null })).toEqual({
      value: { count: 1, tag: null },
    });
    expect(validate(nullableAnyOf, { count: 1, tag: 123 })).toHaveProperty("issues");

    const oneOfSchema = defineJsonSchema({
      ...base,
      properties: {
        ...base.properties,
        tag: { oneOf: [{ pattern: backref, type: "string" }, { type: "null" }] },
      },
    });
    expect(validate(oneOfSchema, { count: "bad", tag: "a-a" })).toEqual(countIssue);
    expect(validate(oneOfSchema, { count: 1, tag: 123 })).toHaveProperty("issues");

    const overlappingOneOf = defineJsonSchema({
      oneOf: [
        { pattern: backref, type: "string" },
        { pattern: "^[0-9]+$", type: "string" },
      ],
    });
    expect(validate(overlappingOneOf, "123")).toEqual({ value: "123" });

    const definiteDoubleOneOf = defineJsonSchema({
      oneOf: [
        { type: "string" },
        { minLength: 1, type: "string" },
        { pattern: backref, type: "string" },
      ],
    });
    expect(validate(definiteDoubleOneOf, "abc")).toEqual({
      issues: [{ message: "Must match exactly one schema." }],
    });

    const patternPropsSchema = defineJsonSchema({
      ...base,
      additionalProperties: false,
      patternProperties: { [backref]: { type: "string" }, "^x-": { type: "number" } },
    });
    expect(validate(patternPropsSchema, { count: "bad" })).toEqual(countIssue);
    expect(validate(patternPropsSchema, { count: 1, extra: "ok" })).toEqual({
      value: { count: 1, extra: "ok" },
    });
    expect(validate(patternPropsSchema, { count: 1, "x-n": "bad" })).toEqual({
      issues: [{ message: 'Instance type "string" is invalid. Expected "number".', path: ["x-n"] }],
    });

    const notWithSibling = defineJsonSchema({
      ...base,
      properties: {
        ...base.properties,
        tag: { not: { pattern: backref, type: "string" } },
      },
    });
    expect(validate(notWithSibling, { count: "bad", tag: "a-a" })).toEqual(countIssue);
    expect(validate(notWithSibling, { count: 1, tag: "a-a" })).toEqual({
      value: { count: 1, tag: "a-a" },
    });

    const definiteNotAnyOf = defineJsonSchema({
      not: { anyOf: [{ pattern: backref, type: "string" }, { type: "string" }] },
    });
    expect(validate(definiteNotAnyOf, "abc")).toEqual({
      issues: [{ message: "Disallowed schema." }],
    });

    const conditionalSchema = defineJsonSchema({
      ...base,
      else: { properties: { flag: { type: "number" } } },
      if: { properties: { tag: { pattern: backref, type: "string" } } },
      // eslint-disable-next-line unicorn/no-thenable -- `then` is a JSON Schema keyword here
      then: { properties: { flag: { type: "boolean" } } },
    });
    expect(validate(conditionalSchema, { count: "bad", flag: "x", tag: "a-a" })).toEqual(
      countIssue,
    );
    expect(validate(conditionalSchema, { count: 1, flag: "x", tag: "a-a" })).toEqual({
      value: { count: 1, flag: "x", tag: "a-a" },
    });

    const conditionalUnevaluatedProps = defineJsonSchema({
      else: { properties: { foo: { type: "number" } } },
      if: { properties: { tag: { pattern: backref, type: "string" } } },
      properties: { tag: { type: "string" } },
      // eslint-disable-next-line unicorn/no-thenable -- `then` is a JSON Schema keyword here
      then: { properties: { foo: { type: "number" } } },
      type: "object",
      unevaluatedProperties: false,
    });
    expect(validate(conditionalUnevaluatedProps, { foo: 1, tag: "a-a" })).toEqual({
      value: { foo: 1, tag: "a-a" },
    });
    expect(validate(conditionalUnevaluatedProps, { extra: 2, foo: 1, tag: "a-a" })).toEqual({
      issues: [{ message: 'Unrecognized key: "extra"' }],
    });

    const conditionalUnevaluatedItems = defineJsonSchema({
      else: { prefixItems: [{ type: "string" }, { type: "number" }] },
      if: { prefixItems: [{ pattern: backref, type: "string" }] },
      // eslint-disable-next-line unicorn/no-thenable -- `then` is a JSON Schema keyword here
      then: { prefixItems: [{ type: "string" }, { type: "number" }] },
      type: "array",
      unevaluatedItems: false,
    });
    expect(validate(conditionalUnevaluatedItems, ["a-a", 1])).toEqual({ value: ["a-a", 1] });
    expect(validate(conditionalUnevaluatedItems, ["a-a", 1, "extra"])).toEqual({
      issues: [{ message: "Disallowed value.", path: ["2"] }],
    });

    const containsSchema = defineJsonSchema({
      ...base,
      properties: {
        ...base.properties,
        list: { contains: { pattern: backref, type: "string" }, type: "array" },
      },
    });
    expect(validate(containsSchema, { count: "bad", list: ["a-a"] })).toEqual(countIssue);
    expect(validate(containsSchema, { count: 1, list: [1, 2] })).toHaveProperty("issues");

    const negatedUnsupportedFailClosed = createJsonSchemaValidator(
      { not: { pattern: backref, type: "string" } },
      undefined,
      { failClosed: true },
    );
    expect(negatedUnsupportedFailClosed("a-a")).toEqual({
      issues: [{ message: "unsupported pattern" }],
    });

    const negatedUnsupportedThrowing = createJsonSchemaValidator(
      { not: { pattern: backref, type: "string" } },
      undefined,
      { failClosed: true, throwOnLimit: true },
    );
    expect(() => negatedUnsupportedThrowing("a-a")).toThrow(JsonSchemaValidationLimitError);

    const negatedUnsupportedPassThrough = defineJsonSchema({
      not: { pattern: backref, type: "string" },
    });
    expect(validate(negatedUnsupportedPassThrough, "a-a")).toEqual({ value: "a-a" });
  });

  it("validates schemas with large subschema lists without hitting argument-count limits", () => {
    const schema = defineJsonSchema({
      prefixItems: Array.from({ length: 150_000 }, () => true),
      type: "array",
    });
    expect(validate(schema, [])).toEqual({ value: [] });
  });

  it("preserves legacy id fallback when $id is empty or fragment-only", () => {
    const schema = defineJsonSchema({
      $defs: {
        nested: {
          $id: "#frag",
          id: "https://example.com/nested.json",
          type: "number",
        },
      },
      $id: "",
      id: "https://example.com/root.json",
      $ref: "nested.json",
    });
    expect(validate(schema, 42)).toEqual({ value: 42 });
    expect(validate(schema, "bad")).toHaveProperty("issues");
  });
});
