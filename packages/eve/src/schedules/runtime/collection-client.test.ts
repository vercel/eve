import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";
import { ContextContainer } from "#context/container.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import {
  createScheduleCollectionClient,
  type ScheduleBoundCallContext,
} from "#schedules/runtime/collection-client.js";

const callContext: ScheduleBoundCallContext = {
  abortSignal: new AbortController().signal,
  application: "fixture",
  collection: "requests",
  channel: { kind: "unknown", metadata: {} },
  ctx: new ContextContainer(),
  session: {
    id: "session-alice",
    auth: {
      current: {
        attributes: { secret: "not-persisted" },
        authenticator: "test",
        principalId: "alice",
        principalType: "user",
      },
      initiator: null,
    },
  },
};
const payload = { task: "Summarize the week.", destination: "my-dm" as const };
function setup() {
  const provider = inMemoryScheduleProvider();
  const create = vi.spyOn(provider, "create");
  const definition = defineDynamicSchedules({
    provider,
    inputSchema: z
      .object({ task: z.string().min(1), destination: z.enum(["my-dm", "team-channel"]) })
      .strict(),
    auth: () => null,
    run: async () => {},
  });
  const client = createScheduleCollectionClient(definition, callContext);
  return { provider, definition, client, create };
}
const input = { name: "report", expression: { type: "delay" as const, minutes: 5 }, payload };

describe("dynamic schedules client", () => {
  it("allows repeated display names while returning distinct management names", async () => {
    const { client } = setup();
    const first = await client.create(input);
    const second = await client.create(input);
    expect(first.displayName).toBe("report");
    expect(second.displayName).toBe("report");
    expect(first.name).not.toBe(second.name);
    await client.delete(first.name);
    await expect(client.get(second.name)).resolves.toMatchObject({ displayName: "report" });
    const longest = await client.create({ ...input, name: "r".repeat(256) });
    expect(longest.name).toHaveLength(256);
    await expect(client.get(longest.name)).resolves.toMatchObject({ displayName: "r".repeat(218) });
  });
  it("stores validated destination intent and a separate credential-free creator reference", async () => {
    const { client, create } = setup();
    await client.create(input);
    expect(create.mock.calls[0]![1].payload).toEqual({
      eve: { application: "fixture", collection: "requests", version: 3 },
      envelope: {
        version: 3,
        payload,
        scope: '["user","test",null,"alice"]',
        principal: { type: "user", authenticator: "test", principalId: "alice" },
      },
    });
  });

  it("returns editable inputs from get without leaking prepared data and supports read-edit-replace", async () => {
    const { definition, client: plain, provider } = setup();
    const prepared = createScheduleCollectionClient(
      defineDynamicSchedules({
        provider,
        inputSchema: definition.inputSchema,
        preparePayload: (editable) => ({ editable, privateDestination: "captured-channel" }),
        auth: () => null,
        run: () => {},
      }),
      callContext,
    );
    const created = await prepared.create(input);
    await expect(prepared.list()).resolves.toEqual({ cursor: null, data: [created] });

    const current = await prepared.get(created.name);
    expect(current).toEqual({ ...created, payload });
    await prepared.update(created.name, { payload: { ...current!.payload!, task: "Be concise." } });
    await expect(prepared.get(created.name)).resolves.toMatchObject({
      payload: { ...payload, task: "Be concise." },
    });

    const plainCreated = await plain.create(input);
    await expect(plain.get(plainCreated.name)).resolves.toEqual({ ...plainCreated, payload });

    const legacy = await plain.create(input);
    await expect(prepared.get(legacy.name)).resolves.toEqual(legacy);

    const { getPayload: _getPayload, ...metadataOnlyProvider } = provider;
    const withoutGetPayload = createScheduleCollectionClient(
      { ...definition, provider: metadataOnlyProvider },
      callContext,
    );
    await expect(withoutGetPayload.get(plainCreated.name)).resolves.toEqual(plainCreated);
  });

  it("snapshots editable input before a mutating preparePayload hook runs", async () => {
    const provider = inMemoryScheduleProvider();
    const nestedSchema = z
      .object({
        task: z.string().min(1),
        options: z.object({ tone: z.string() }),
      })
      .strict();
    const client = createScheduleCollectionClient(
      defineDynamicSchedules({
        provider,
        inputSchema: nestedSchema,
        preparePayload: (editable) => {
          editable.options.tone = "mutated";
          return Object.assign(editable, { privateDestination: "captured-channel" });
        },
        auth: () => null,
        run: () => {},
      }),
      callContext,
    );
    const editablePayload = { task: "Summarize", options: { tone: "brief" } };
    const created = await client.create({
      name: "report",
      expression: { type: "delay", minutes: 5 },
      payload: editablePayload,
    });
    await expect(client.get(created.name)).resolves.toEqual({
      ...created,
      payload: { task: "Summarize", options: { tone: "brief" } },
    });
  });

  it("preserves the provider receiver when invoking getPayload", async () => {
    const backing = inMemoryScheduleProvider();
    class StatefulProvider {
      readonly kind = "stateful";
      #inner = backing;
      create(
        context: Parameters<typeof backing.create>[0],
        schedule: Parameters<typeof backing.create>[1],
      ) {
        return this.#inner.create(context, schedule);
      }
      list(context: Parameters<typeof backing.list>[0], query: Parameters<typeof backing.list>[1]) {
        return this.#inner.list(context, query);
      }
      get(context: Parameters<typeof backing.get>[0], name: string) {
        return this.#inner.get(context, name);
      }
      getPayload(context: Parameters<typeof backing.get>[0], name: string) {
        return this.#inner.getPayload!(context, name);
      }
      update(
        context: Parameters<typeof backing.update>[0],
        name: string,
        patch: Parameters<typeof backing.update>[2],
      ) {
        return this.#inner.update(context, name, patch);
      }
      enable(context: Parameters<typeof backing.enable>[0], name: string) {
        return this.#inner.enable(context, name);
      }
      disable(context: Parameters<typeof backing.disable>[0], name: string) {
        return this.#inner.disable(context, name);
      }
      invoke(context: Parameters<typeof backing.invoke>[0], name: string) {
        return this.#inner.invoke(context, name);
      }
      delete(context: Parameters<typeof backing.delete>[0], name: string) {
        return this.#inner.delete(context, name);
      }
    }
    const { definition } = setup();
    const client = createScheduleCollectionClient(
      { ...definition, provider: new StatefulProvider() },
      callContext,
    );
    const created = await client.create(input);
    await expect(client.get(created.name)).resolves.toEqual({ ...created, payload });
  });

  it("asks the provider to validate timing before it prepares a create or a timing update", async () => {
    const { definition, provider, create } = setup();
    const prepare = vi.fn(
      (value: { task: string; destination: "my-dm" | "team-channel" }) => value,
    );
    const validateExpression = vi.fn(async (expression: { type: string; cron?: string }) => {
      if (expression.cron === "0 9 * * MON") throw new Error("Provider can't run MON.");
    });
    const client = createScheduleCollectionClient(
      { ...definition, provider: { ...provider, validateExpression }, preparePayload: prepare },
      callContext,
    );
    const cron = (value: string) => ({ type: "cron" as const, cron: value });

    await expect(
      client.prepareCreate({ ...input, expression: cron("0 9 * * MON") }),
    ).rejects.toThrow("Provider can't run MON.");
    expect(prepare).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    const created = await client.create({ ...input, expression: cron("0 9 * * 1") });
    await expect(
      client.prepareUpdate(created.name, { expression: cron("0 9 * * MON") }),
    ).rejects.toThrow("Provider can't run MON.");
    for (const bound of [client, setup().client]) {
      await expect(bound.prepareCreate({ ...input, expression: cron("0 9 * *") })).rejects.toThrow(
        "exactly five fields",
      );
    }
    await client.prepareCreate(input);
    expect(validateExpression).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "single", timezone: "UTC" }),
    );
  });

  it("rejects invalid input before preparation, and rejected or oversized preparation before writes", async () => {
    const { definition, create } = setup();
    const prepare = vi.fn((value: { task: string; destination: "my-dm" | "team-channel" }) => {
      if (value.task === "reject") throw new Error("Destination unavailable.");
      return { message: "x".repeat(64 * 1024) };
    });
    const client = createScheduleCollectionClient(
      {
        inputSchema: definition.inputSchema,
        provider: definition.provider,
        preparePayload: prepare,
        auth: () => null,
        run: () => {},
      },
      callContext,
    );
    await expect(client.create({ ...input, payload: { ...payload, task: "" } })).rejects.toThrow(
      "Invalid schedule payload",
    );
    expect(prepare).not.toHaveBeenCalled();
    await expect(
      client.create({ ...input, payload: { ...payload, task: "reject" } }),
    ).rejects.toThrow("Destination unavailable");
    await expect(client.create(input)).rejects.toThrow("recreate the schedule");
    expect(create).not.toHaveBeenCalled();
  });

  it.each([false, true])("caller isolation and scope (scheduled: %s)", async (scheduled) => {
    const { definition, provider } = setup();
    const context = {
      ...callContext,
      session: {
        ...callContext.session,
        schedule: scheduled ? { definition: "requests", occurrenceId: "exec-1" } : undefined,
      },
    };
    const client = createScheduleCollectionClient(definition, context);
    const created = await client.create(input);
    const bob = createScheduleCollectionClient(definition, {
      ...context,
      session: {
        ...context.session,
        id: "bob",
        auth: {
          current: { ...callContext.session.auth.current!, principalId: "bob" },
          initiator: null,
        },
      },
    });
    await expect(bob.get(created.name)).resolves.toBeNull();
    await expect(bob.list()).resolves.toEqual({ cursor: null, data: [] });
    await expect(bob.update(created.name, { payload })).rejects.toThrow("not found");
    const scope = vi.fn(() => null);
    const prepare = vi.fn(
      (value: { task: string; destination: "my-dm" | "team-channel" }) => value,
    );
    const denied = createScheduleCollectionClient(
      { ...definition, scope, preparePayload: prepare },
      context,
    );
    const get = vi.spyOn(provider, "get");
    await expect(denied.get(created.name)).rejects.toThrow("not available");
    await expect(denied.delete(created.name)).rejects.toThrow("not available");
    await expect(denied.update(created.name, { payload })).rejects.toThrow("not available");
    await expect(denied.create(input)).rejects.toThrow("not available");
    expect(scope.mock.calls).toHaveLength(4);
    expect(prepare).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects empty, unsupported, invalid, and missing schedule updates without writing", async () => {
    const { client, provider } = setup();
    const created = await client.create(input);
    const update = vi.spyOn(provider, "update");
    // @ts-expect-error TypeScript callers must supply timing or replacement payload.
    await expect(client.update(created.name, {})).rejects.toThrow(
      "requires an expression or replacement payload",
    );
    await expect(client.update(created.name, { name: "renamed" } as never)).rejects.toThrow(
      "does not support",
    );
    await expect(
      client.update(created.name, { payload: { ...payload, task: "" } }),
    ).rejects.toThrow("Invalid schedule payload");
    await expect(client.update("missing", { payload })).rejects.toThrow("not found");
    await expect(
      client.update(created.name, { expression: { type: "delay", minutes: 0 } }),
    ).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    await expect(client.get(created.name)).resolves.toEqual({ ...created, payload });
  });

  it("tells preparePayload the timing a write leaves the schedule with", async () => {
    const { definition } = setup();
    const timings: unknown[] = [];
    const client = createScheduleCollectionClient(
      {
        ...definition,
        preparePayload: (
          value: { task: string; destination: "my-dm" | "team-channel" },
          context,
        ) => {
          timings.push(context.expression);
          return value;
        },
      },
      callContext,
    );
    const cron = { type: "cron" as const, cron: "0 9 * * 1" };
    const created = await client.create({ ...input, expression: cron });
    await client.update(created.name, { payload });
    await client.update(created.name, { payload, expression: input.expression });
    expect(timings).toEqual([cron, cron, input.expression]);
  });
});
