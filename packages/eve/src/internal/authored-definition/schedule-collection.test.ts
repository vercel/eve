import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { scheduleCollectionTools } from "#schedules/tools/collection.js";
import { normalizeScheduleCollectionDefinition } from "#internal/authored-definition/schedule-collection.js";
import { callableJsonSchema } from "#testing/callable-schema.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import { defineJsonSchema, serializeInputSchema, toInputSchema } from "#tools/schema.js";

const valid = {
  provider: inMemoryScheduleProvider(),
  inputSchema: z.object({ task: z.string() }),
  auth: () => null,
  run: async () => {},
};

describe("normalizeScheduleCollectionDefinition", () => {
  it.each([
    ["no auth", { auth: undefined }, '"auth" is required'],
    ["no input schema", { inputSchema: undefined }, '"inputSchema" is required'],
    [
      "a function without schema metadata",
      { inputSchema: () => ({}) },
      '"inputSchema" is required',
    ],
    ["a malformed schema", { inputSchema: { "~standard": {} } }, "validate function"],
    ["no run", { run: undefined }, '"run" is required'],
    [
      "a malformed preparation hook",
      { preparePayload: true },
      '"preparePayload" must be a function',
    ],
    [
      "approval for an unsupported operation",
      { approval: { rename: () => "user-approval" } },
      "rename",
    ],
    [
      "an invalid tool exposure",
      { tool: "hidden" },
      'Expected "tool" to be true, false, or "deferred".',
    ],
    ["the removed capture hook", { resolvePayload: () => ({}) }, "resolvePayload"],
    ["the removed deliveries", { deliveries: {} }, "deliveries"],
  ])("rejects a definition with %s", (_label, override, message) => {
    const definition = defineDynamicSchedules({ ...valid, ...override } as never);
    expect(() => normalizeScheduleCollectionDefinition(definition, "Invalid.")).toThrow(message);
  });

  it("rejects model approval configuration on code-only definitions at type and runtime boundaries", () => {
    const invalid = {
      ...valid,
      tool: false as const,
      approval: { create: () => "user-approval" as const },
    };
    // @ts-expect-error Code-only scheduling cannot configure model-call approval.
    const definition = defineDynamicSchedules(invalid);
    expect(() => normalizeScheduleCollectionDefinition(definition, "Invalid.")).toThrow(
      "cannot be configured",
    );
  });

  it("rejects a named scope's approval on code-only definitions at type and runtime boundaries", () => {
    const { scope: _scope, ...shared } = valid as typeof valid & { scope?: unknown };
    const invalid = {
      ...shared,
      tool: false as const,
      scopes: {
        personal: { resolve: () => "alice", approval: { create: () => "user-approval" as const } },
      },
    };
    // @ts-expect-error A code-only definition's scopes cannot configure model-call approval.
    const definition = defineDynamicSchedules(invalid);
    expect(() => normalizeScheduleCollectionDefinition(definition, "Invalid.")).toThrow(
      '"scopes.personal.approval" cannot be configured when tool is false',
    );
    const { approval: _approval, ...personal } = invalid.scopes.personal;
    expect(() =>
      normalizeScheduleCollectionDefinition(
        defineDynamicSchedules({ ...shared, tool: false, scopes: { personal } }),
        "Invalid.",
      ),
    ).not.toThrow();
  });

  it("defaults to Vercel and preserves an explicit provider override", () => {
    vi.stubEnv("EVE_DEV", "");
    try {
      const { provider, ...options } = valid;
      const implicit = defineDynamicSchedules({ ...options });
      expect(normalizeScheduleCollectionDefinition(implicit, "Invalid.").provider.kind).toBe(
        "vercel",
      );
      expect(defineDynamicSchedules({ ...options, provider }).provider).toBe(provider);
      vi.stubEnv("EVE_DEV", "1");
      expect(defineDynamicSchedules({ ...options }).provider.kind).toBe("in-memory");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["", " ", "has space", "daily.report", "/requests", "requests/", "a//b", "é", 7])(
    "rejects the id %j",
    (id) => {
      const definition = defineDynamicSchedules({ ...valid, id } as never);
      expect(() => normalizeScheduleCollectionDefinition(definition, "Invalid.")).toThrow(
        'Invalid. "id" must be',
      );
    },
  );

  it("rejects an id longer than 64 characters", () => {
    const definition = defineDynamicSchedules({ ...valid, id: "a".repeat(65) });
    expect(() => normalizeScheduleCollectionDefinition(definition, "Invalid.")).toThrow('"id"');
  });

  it.each([
    "requests",
    "native-channel-workflows",
    "billing/requests",
    "crm__sync",
    "a".repeat(64),
  ])("accepts the id %j", (id) => {
    const definition = defineDynamicSchedules({ ...valid, id });
    expect(normalizeScheduleCollectionDefinition(definition, "Invalid.").id).toBe(id);
  });

  it("accepts a callable Standard Schema and callback without configured deliveries", () => {
    const inputSchema = callableJsonSchema<{ task: string }>({ type: "object" });
    expect(() =>
      normalizeScheduleCollectionDefinition(
        defineDynamicSchedules({ ...valid, inputSchema }),
        "Invalid.",
      ),
    ).not.toThrow();
  });
});

describe("schedule collection tool payloads", () => {
  it("returns defaults applied by a callable Standard Schema payload validator", async () => {
    const inputSchema = callableJsonSchema<{ task: string }>({
      type: "object",
      properties: { task: { type: "string", default: "Send report" } },
    });
    const definition = defineDynamicSchedules({ ...valid, inputSchema });
    const create = scheduleCollectionTools(definition, "requests")!.schedule__requests__create!;
    const input = { name: "report", expression: { type: "delay", minutes: 1 }, payload: {} };

    await expect(toInputSchema(create.inputSchema)!["~standard"].validate(input)).resolves.toEqual({
      value: { ...input, payload: { task: "Send report" } },
    });
  });

  it("validates and emits JSON Schema identically for Zod and non-Zod Standard Schema payloads", async () => {
    const zodDefinition = defineDynamicSchedules({
      ...valid,
      inputSchema: z.object({ task: z.string().default("Send report"), count: z.number().int() }),
    });
    const zodTools = scheduleCollectionTools(zodDefinition, "requests")!;
    const zodCreate = zodTools.schedule__requests__create!;
    const zodUpdate = zodTools.schedule__requests__update!;

    expect(serializeInputSchema(zodCreate.inputSchema)).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["name", "expression", "payload"],
      properties: {
        payload: {
          type: "object",
          properties: {
            task: { type: "string", default: "Send report" },
            count: { type: "integer" },
          },
          required: ["count"],
        },
      },
    });
    await expect(
      toInputSchema(zodCreate.inputSchema)!["~standard"].validate({
        name: "report",
        expression: { type: "delay", minutes: 1 },
        payload: { count: 2 },
      }),
    ).resolves.toEqual({
      value: {
        name: "report",
        expression: { type: "delay", minutes: 1 },
        payload: { task: "Send report", count: 2 },
      },
    });
    await expect(
      toInputSchema(zodCreate.inputSchema)!["~standard"].validate({
        name: "report",
        expression: { type: "delay", minutes: 1 },
        payload: { count: "bad" },
      }),
    ).resolves.toMatchObject({
      issues: [{ path: ["payload", "count"] }],
    });
    await expect(
      toInputSchema(zodUpdate.inputSchema)!["~standard"].validate({ name: "report--1" }),
    ).resolves.toMatchObject({
      issues: [{ message: "Schedule update requires an expression or replacement payload." }],
    });
    await expect(
      toInputSchema(zodUpdate.inputSchema)!["~standard"].validate({
        name: "report--1",
        expression: { type: "cron", cron: "0 9 * * *", timezone: "UTC", jitter: 5 },
      }),
    ).resolves.toEqual({
      value: {
        name: "report--1",
        expression: { type: "cron", cron: "0 9 * * *", timezone: "UTC", jitter: 5 },
      },
    });
  });

  it("rebases document-local references in the advertised payload schema", () => {
    const inputSchema = defineJsonSchema({
      type: "object",
      definitions: { Task: { type: "string" } },
      properties: {
        task: { $ref: "#/definitions/Task" },
        next: { anyOf: [{ $ref: "#" }, { type: "null" }] },
        external: { $ref: "https://example.com/schema#/definitions/Task" },
        resource: { $id: "https://example.com/resource", items: { $ref: "#" } },
      },
      examples: [{ task: "Send report", $ref: "#" }],
    });
    const definition = defineDynamicSchedules({ ...valid, inputSchema });
    const create = scheduleCollectionTools(definition, "requests")!.schedule__requests__create!;

    expect(serializeInputSchema(create.inputSchema)).toMatchObject({
      properties: {
        payload: {
          definitions: { Task: { type: "string" } },
          properties: {
            task: { $ref: "#/properties/payload/definitions/Task" },
            next: { anyOf: [{ $ref: "#/properties/payload" }, { type: "null" }] },
            external: { $ref: "https://example.com/schema#/definitions/Task" },
            resource: { $id: "https://example.com/resource", items: { $ref: "#" } },
          },
          examples: [{ task: "Send report", $ref: "#" }],
        },
      },
    });
  });

  it("lets defaultable whole-payload schemas run when payload is omitted", async () => {
    const defaultingZod = defineDynamicSchedules({
      ...valid,
      inputSchema: z.object({ task: z.string() }).default({ task: "Send report" }),
    });
    const zodCreate = scheduleCollectionTools(defaultingZod, "daily")!.schedule__daily__create!;
    const advertised = serializeInputSchema(zodCreate.inputSchema);
    expect(advertised.required).not.toContain("payload");
    await expect(
      toInputSchema(zodCreate.inputSchema)!["~standard"].validate({
        name: "morning",
        expression: { type: "delay", minutes: 10 },
      }),
    ).resolves.toEqual({
      value: {
        name: "morning",
        expression: { type: "delay", minutes: 10 },
        payload: { task: "Send report" },
      },
    });

    const requiredCreate = scheduleCollectionTools(
      defineDynamicSchedules({ ...valid, inputSchema: z.object({ task: z.string() }) }),
      "strict",
    )!.schedule__strict__create!;
    expect(serializeInputSchema(requiredCreate.inputSchema).required).toContain("payload");
    await expect(
      toInputSchema(requiredCreate.inputSchema)!["~standard"].validate({
        name: "morning",
        expression: { type: "delay", minutes: 10 },
      }),
    ).resolves.toMatchObject({
      issues: [{ path: ["payload"] }],
    });
  });
});
