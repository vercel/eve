import { describe, expect, it } from "vitest";

import { renderOutputType, renderToolSignature } from "./signature.js";

describe("renderToolSignature", () => {
  it.each([
    {
      name: "renders required and optional fields, literals, unions, and arrays",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer" },
          kind: { type: "string", enum: ["a", "b"] },
          version: { const: 2 },
          note: { type: ["string", "null"] },
          value: { anyOf: [{ type: "string" }, { type: "number" }] },
          tags: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
        },
        required: ["id", "kind"],
      },
      expected:
        'f(input: { id: number; kind: "a" | "b"; version?: 2; note?: string | null; value?: string | number; tags?: (string | number)[] }): Promise<unknown>',
    },
    {
      name: "quotes keys that are not identifiers and renders open objects as records",
      inputSchema: {
        type: "object",
        properties: { "x-trace-id": { type: "string" }, meta: { type: "object" } },
        additionalProperties: { type: "boolean" },
      },
      expected:
        'f(input: { "x-trace-id"?: string; meta?: Record<string, unknown>; [key: string]: boolean }): Promise<unknown>',
    },
    {
      name: "keeps descriptions and constraints as comments without breaking out of them",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", pattern: "^\\d{4}$", description: "Year as YYYY." },
          limit: { type: "integer", maximum: 50, description: "Stops at */ here" },
        },
      },
      expected:
        'f(input: { date?: string /* Year as YYYY; pattern: "^\\\\d{4}$" */; limit?: number /* Stops at * / here; maximum: 50 */ }): Promise<unknown>',
    },
    {
      name: "resolves local refs and stops at cycles",
      inputSchema: {
        type: "object",
        properties: { node: { $ref: "#/$defs/Node" } },
        required: ["node"],
        $defs: {
          Node: {
            type: "object",
            properties: { name: { type: "string" }, next: { $ref: "#/$defs/Node" } },
            required: ["name"],
          },
        },
      },
      expected: "f(input: { node: { name: string; next?: unknown } }): Promise<unknown>",
    },
    {
      name: "comments a referenced property from its target, preferring its own keywords",
      inputSchema: {
        type: "object",
        properties: {
          url: { $ref: "#/$defs/Url" },
          home: { $ref: "#/$defs/HomeUrl", description: "Home page." },
        },
        $defs: {
          HomeUrl: { $ref: "#/$defs/Url" },
          Url: { type: "string", format: "uri", description: "A web address." },
        },
      },
      expected:
        'f(input: { url?: string /* A web address; format: "uri" */; home?: string /* Home page; format: "uri" */ }): Promise<unknown>',
    },
    {
      name: "renders the output type",
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      expected: "f(input: Record<string, unknown>): Promise<{ ok: boolean }>",
    },
  ])("$name", ({ inputSchema, outputSchema, expected }) => {
    expect(renderToolSignature({ name: "f", inputSchema, outputSchema })).toBe(expected);
  });

  it("caps the signature length", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [`field${index}`, { type: "string" }]),
    );
    const signature = renderToolSignature({
      name: "f",
      inputSchema: { type: "object", properties },
    });
    expect(signature).toHaveLength(4_000);
    expect(signature.endsWith("...")).toBe(true);
  });

  it("keeps every property name when long descriptions overflow the cap", () => {
    const names = Array.from({ length: 40 }, (_, index) => `field${index}`);
    const properties = Object.fromEntries(
      names.map((name) => [
        name,
        { type: "string", description: `Sets ${name}. ${"x".repeat(200)}` },
      ]),
    );
    const signature = renderToolSignature({
      name: "f",
      inputSchema: { type: "object", properties },
    });
    expect(signature.length).toBeLessThanOrEqual(4_000);
    expect(names.filter((name) => !signature.includes(`${name}?:`))).toEqual([]);
  });

  it("bounds the work for schemas whose shared refs expand exponentially", () => {
    const $defs = Object.fromEntries(
      Array.from({ length: 8 }, (_, level) => [
        `L${level}`,
        {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 10 }, (_, index) => [
              `p${index}`,
              { $ref: `#/$defs/L${level + 1}` },
            ]),
          ),
        },
      ]),
    );
    const started = performance.now();
    const signature = renderToolSignature({
      name: "f",
      inputSchema: { $ref: "#/$defs/L0", $defs },
    });
    // @timing-ok: guards against exponential $ref expansion; 10 levels of fan-out take minutes if it regresses
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(signature.length).toBeLessThanOrEqual(4_000);
  });

  it("keeps input parameter descriptions when a large output schema is capped", () => {
    const signature = renderToolSignature({
      name: "github__repos_get",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string", description: "The account owner of the repository." },
          repo: { type: "string", description: "The repository name without the .git extension." },
        },
        required: ["owner", "repo"],
      },
      outputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 80 }, (_, index) => [
            `field_name_${index}`,
            { type: "string", description: "x".repeat(80) },
          ]),
        ),
      },
    });
    expect(signature).toContain("owner: string /* The account owner of the repository */");
    expect(signature).toContain(
      "repo: string /* The repository name without the .git extension */",
    );
    expect(signature).not.toContain("xxx");
  });
});

describe("renderOutputType", () => {
  it("renders the type a call resolves to", () => {
    expect(
      renderOutputType({
        type: "object",
        properties: { content: { type: "string" }, nextOffset: { type: "integer" } },
        required: ["content"],
      }),
    ).toBe("{ content: string; nextOffset?: number }");
  });

  it.each([
    ["no schema", undefined],
    ["a schema that says nothing about the value", {}],
  ])("renders nothing for %s", (_name, schema) => {
    expect(renderOutputType(schema)).toBeUndefined();
  });

  it("drops descriptions before any property name to stay within 1,000 characters", () => {
    const names = Array.from({ length: 20 }, (_, index) => `field${index}`);
    const type = renderOutputType({
      type: "object",
      properties: Object.fromEntries(
        names.map((name) => [name, { type: "string", description: "x".repeat(100) }]),
      ),
    });
    expect(type!.length).toBeLessThanOrEqual(1_000);
    expect(names.filter((name) => !type!.includes(`${name}?: string`))).toEqual([]);
    expect(type).not.toContain("xxx");
  });

  it("cuts a type whose property names alone pass 1,000 characters", () => {
    const type = renderOutputType({
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`field${index}`, { type: "string" }]),
      ),
    });
    expect(type).toHaveLength(1_000);
    expect(type!.endsWith("...")).toBe(true);
  });
});
