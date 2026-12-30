import { describe, expect, it } from "vitest";

import type { JsonObject } from "#shared/json.js";
import {
  createJsonSchemaValidator,
  JsonSchemaValidationLimitError,
} from "#tools/json-schema-validator.js";

describe("createJsonSchemaValidator", () => {
  it("resolves $dynamicRef / $dynamicAnchor via the 2020-12 dynamic scope stack", () => {
    const schema = {
      $defs: {
        baseTree: {
          $id: "https://example.com/base-tree",
          $defs: {
            meta: {
              $dynamicAnchor: "nodeMeta",
              type: "string",
            },
          },
          properties: {
            meta: { $dynamicRef: "#nodeMeta" },
            next: { $ref: "#" },
          },
          type: "object",
        },
        strictMeta: {
          $dynamicAnchor: "nodeMeta",
          minimum: 1,
          type: "integer",
        },
      },
      $id: "https://example.com/strict-tree",
      $ref: "https://example.com/base-tree",
    };

    const validate = createJsonSchemaValidator(schema, undefined, { failClosed: true });
    expect(validate({ meta: 42, next: { meta: 7 } })).toEqual({
      value: { meta: 42, next: { meta: 7 } },
    });
    expect("issues" in validate({ meta: "not-an-integer" })).toBe(true);
    expect("issues" in validate({ meta: 1, next: { meta: 0 } })).toBe(true);
  });

  it("threads activeResource into property lookups inside applyDefaults", () => {
    const schema = {
      $defs: {
        sub: {
          $defs: {
            flag: {
              default: true,
              type: "boolean",
            },
          },
          $id: "https://example.com/sub",
          properties: {
            enabled: { $ref: "#/$defs/flag" },
          },
          type: "object",
        },
      },
      $id: "https://example.com/root",
      properties: {
        child: { $ref: "https://example.com/sub" },
      },
      type: "object",
    };

    const validate = createJsonSchemaValidator(schema, undefined, { failClosed: true });
    expect(validate({ child: {} })).toEqual({
      value: { child: { enabled: true } },
    });
  });

  it("separates instanceDepth from schema-applicator depth for deep nullable recursive objects", () => {
    const schema: JsonObject = {
      $defs: {
        Node: {
          properties: {
            next: {
              anyOf: [{ type: "null" }, { $ref: "#/$defs/Node" }],
            },
            value: { type: "number" },
          },
          required: ["value", "next"],
          type: "object",
        },
      },
      $ref: "#/$defs/Node",
    };

    let deep: Record<string, unknown> = { next: null, value: 0 };
    for (let i = 1; i <= 40; i += 1) {
      deep = { next: deep, value: i };
    }

    const validate = createJsonSchemaValidator(schema, undefined, { failClosed: true });
    const result = validate(deep);
    expect("issues" in result).toBe(false);
  });

  it("bounds cumulative recursion depth across chained applicators and nested instances without failing open", () => {
    const defs: Record<string, JsonObject> = {};
    for (let i = 0; i < 20; i += 1) {
      defs[`L${String(i)}`] = { allOf: [{ $ref: `#/$defs/L${String(i + 1)}` }] };
    }
    defs.L20 = {
      properties: { x: { $ref: "#/$defs/L0" } },
      type: "object",
    };
    const schema: JsonObject = { $defs: defs, $ref: "#/$defs/L0" };

    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 64; i += 1) {
      deep = { x: deep };
    }

    const failClosed = createJsonSchemaValidator(schema, undefined, { failClosed: true });
    const closedResult = failClosed(deep);
    expect("issues" in closedResult).toBe(true);
    if ("issues" in closedResult) {
      expect(closedResult.issues?.[0]?.message).toContain("256");
    }

    const failOpenDefault = createJsonSchemaValidator(schema);
    const defaultResult = failOpenDefault(deep);
    expect("issues" in defaultResult).toBe(true);
    if ("issues" in defaultResult) {
      expect(defaultResult.issues?.[0]?.message).toContain("256");
    }

    const throwing = createJsonSchemaValidator(schema, undefined, { throwOnLimit: true });
    expect(() => throwing(deep)).toThrow(JsonSchemaValidationLimitError);
  });

  it("caps cumulative NFA states across distinct patterns in a schema and fails closed", () => {
    const patternProperties = Object.fromEntries(
      Array.from({ length: 4_400 }, (_, i) => [`(a{2}){3000}x${String(i)}`, {}]),
    );
    const schema: JsonObject = { patternProperties, type: "object" };

    const validate = createJsonSchemaValidator(schema);
    expect(validate({ r: 1 })).toEqual({
      issues: [{ message: "Schema validation exceeded maximum complexity budget." }],
    });
    expect(validate({ r: 2 })).toEqual({
      issues: [{ message: "Schema validation exceeded maximum complexity budget." }],
    });

    const throwing = createJsonSchemaValidator(schema, undefined, {
      failClosed: true,
      throwOnLimit: true,
    });
    expect(() => throwing({ r: 1 })).toThrow(JsonSchemaValidationLimitError);

    const negated = createJsonSchemaValidator({ not: schema });
    expect(negated({ r: 1 })).toEqual({
      issues: [{ message: "Schema validation exceeded maximum complexity budget." }],
    });
  });

  it("caps distinct compiled patterns per schema while allowing reuse of identical patterns", () => {
    const manyDistinct: JsonObject = {
      patternProperties: Object.fromEntries(
        Array.from({ length: 600 }, (_, i) => [`^k${String(i)}$`, { type: "number" }]),
      ),
      type: "object",
    };
    const distinctValidator = createJsonSchemaValidator(manyDistinct);
    expect(distinctValidator({ unmatched: 1 })).toEqual({
      issues: [{ message: "Schema validation exceeded maximum complexity budget." }],
    });

    const reusedProperties: Record<string, JsonObject> = {};
    const value: Record<string, string> = {};
    for (let i = 0; i < 600; i += 1) {
      reusedProperties[`p${String(i)}`] = { pattern: "^[a-z]{1,8}$", type: "string" };
      value[`p${String(i)}`] = "ok";
    }
    const reusedValidator = createJsonSchemaValidator({
      properties: reusedProperties,
      type: "object",
    });
    expect(reusedValidator(value)).toEqual({ value });
  });

  it("compiles regex NFAs lazily without skipping syntax checks on unused subschemas", () => {
    const unusedHeavy: JsonObject = {
      $defs: {
        heavy: {
          patternProperties: Object.fromEntries(
            Array.from({ length: 4_400 }, (_, i) => [`(a{2}){3000}x${String(i)}`, {}]),
          ),
          type: "object",
        },
      },
      properties: { ok: { type: "boolean" } },
      type: "object",
    };
    expect(createJsonSchemaValidator(unusedHeavy)({ ok: true })).toEqual({ value: { ok: true } });

    const unusedInvalid: JsonObject = {
      $defs: { bad: { patternProperties: { "[unclosed": {} }, type: "object" } },
      type: "object",
    };
    expect(createJsonSchemaValidator(unusedInvalid, undefined, { failClosed: true })({})).toEqual({
      issues: [{ message: "invalid pattern" }],
    });
  });

  it("validates deeply nested schemas iteratively without overflowing the call stack", () => {
    let deep: JsonObject = { type: "string" };
    for (let i = 0; i < 2_000; i += 1) {
      deep = { allOf: [deep] };
    }
    const result = createJsonSchemaValidator(deep, undefined, { failClosed: true })("ok");
    expect("issues" in result).toBe(true);
    if ("issues" in result) {
      expect(result.issues?.[0]?.message).toContain("256");
    }
  });
});
