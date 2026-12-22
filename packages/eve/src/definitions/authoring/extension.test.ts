import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import { defineExtension, type ExtensionHandle } from "#definitions/authoring/extension.js";

describe("defineExtension", () => {
  it("exposes the declared schema", () => {
    const schema = z.object({ apiKey: z.string() });
    const ext = defineExtension({ config: schema });
    expect(ext.schema).toBe(schema);
  });

  it("binds values from the mount factory call and reads them with defaults applied", () => {
    const ext = defineExtension({
      config: z.object({
        apiKey: z.string(),
        baseUrl: z.string().default("https://api.acme.example"),
      }),
    });

    const mounted = ext({ apiKey: "sk-456" });

    expect(mounted).toBeDefined();
    expect(ext.config).toEqual({ apiKey: "sk-456", baseUrl: "https://api.acme.example" });
  });

  it("lets a bound value override a default", () => {
    const ext = defineExtension({
      config: z.object({ baseUrl: z.string().default("https://default") }),
    });
    ext({ baseUrl: "https://override" });
    expect(ext.config).toEqual({ baseUrl: "https://override" });
  });

  it("applies schema defaults when read before an all-optional mount binds", () => {
    const ext = defineExtension({ config: z.object({ verbose: z.boolean().default(false) }) });
    expect(ext.config).toEqual({ verbose: false });
  });

  it("rejects a missing required field at bind", () => {
    const ext = defineExtension({ config: z.object({ apiKey: z.string() }) });
    // @ts-expect-error apiKey is required by the schema
    expect(() => ext({})).toThrow(/Invalid extension config/);
  });

  it("rejects a wrong-typed value at bind", () => {
    const ext = defineExtension({ config: z.object({ pageSize: z.number() }) });
    // @ts-expect-error pageSize must be a number
    expect(() => ext({ pageSize: "nope" })).toThrow(/Invalid extension config/);
  });

  it("rejects a config schema that validates asynchronously", () => {
    const asyncSchema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value) => ({ value }),
      },
    };
    const ext = defineExtension({ config: asyncSchema });
    expect(() => ext({})).toThrow(/validate synchronously/);
  });

  it("has an empty config and undefined schema with no config declared", () => {
    const ext = defineExtension();
    expect(ext.schema).toBeUndefined();
    expect(ext()).toBeDefined();
    expect(ext.config).toEqual({});
  });

  it("types the config reader from the schema", () => {
    const ext = defineExtension({
      config: z.object({ apiKey: z.string(), tier: z.string().default("free") }),
    });
    ext({ apiKey: "k" });

    const apiKey: string = ext.config.apiKey;
    const tier: string = ext.config.tier;
    // @ts-expect-error apiKey is a string, not a number
    const wrong: number = ext.config.apiKey;
    void wrong;

    expect(apiKey).toBe("k");
    expect(tier).toBe("free");
  });

  it("infers input and output types from a non-Zod Standard Schema", () => {
    const schema: StandardSchemaV1<
      { readonly apiKey: string; readonly retries?: number },
      { readonly apiKey: string; readonly retries: number }
    > = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate(value) {
          if (typeof value !== "object" || value === null) {
            return { issues: [{ message: "Expected an object." }] };
          }
          const record = value as Record<string, unknown>;
          if (typeof record.apiKey !== "string") {
            return { issues: [{ message: "Expected string.", path: ["apiKey"] }] };
          }
          return {
            value: {
              apiKey: record.apiKey,
              retries: typeof record.retries === "number" ? record.retries : 3,
            },
          };
        },
      },
    };
    const ext = defineExtension({ config: schema });
    ext({ apiKey: "custom-key" });
    const apiKey: string = ext.config.apiKey;
    const retries: number = ext.config.retries;
    // @ts-expect-error retries is a number, not a string
    const wrong: string = ext.config.retries;
    void wrong;

    expect(apiKey).toBe("custom-key");
    expect(retries).toBe(3);
  });

  it("preserves ExtensionHandle<typeof schema> assignability and schema-specific members", () => {
    const schema = z.object({ apiKey: z.string(), retries: z.number().default(2) });
    const ext: ExtensionHandle<typeof schema> = defineExtension({ config: schema });
    ext({ apiKey: "legacy-key" });
    const apiKey: string = ext.config.apiKey;
    const retries: number = ext.config.retries;
    expect(ext.schema.shape.apiKey).toBeDefined();
    expect({ apiKey, retries }).toEqual({ apiKey: "legacy-key", retries: 2 });
  });
});
