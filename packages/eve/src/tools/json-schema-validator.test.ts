import { describe, expect, it } from "vitest";

import type { JsonObject } from "#shared/json.js";
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";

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
});
