import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ContextContainer } from "#context/container.js";
import { defineDynamicSchedules, ScheduleAlreadyExistsError } from "#schedules/subscription.js";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import { vercelScheduleProvider } from "#schedules/providers/vercel.js";
import { scheduleCollectionTools } from "#schedules/tools/collection.js";
import { serializeInputSchema } from "#tools/schema.js";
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

  it("snapshots editable input before mutating preparePayload hooks and preserves custom provider receivers", async () => {
    const nestedSchema = z
      .object({
        task: z.string().min(1),
        options: z.object({ tags: z.array(z.string()) }).strict(),
      })
      .strict();
    const backing = inMemoryScheduleProvider();
    class BoundProvider {
      readonly kind = "bound";
      private readonly inner = backing;
      create: typeof backing.create = (context, schedule) => this.inner.create(context, schedule);
      list: typeof backing.list = (context, query) => this.inner.list(context, query);
      get: typeof backing.get = (context, name) => this.inner.get(context, name);
      update: typeof backing.update = (context, name, patch) =>
        this.inner.update(context, name, patch);
      enable: typeof backing.enable = (context, name) => this.inner.enable(context, name);
      disable: typeof backing.disable = (context, name) => this.inner.disable(context, name);
      invoke: typeof backing.invoke = (context, name) => this.inner.invoke(context, name);
      delete: typeof backing.delete = (context, name) => this.inner.delete(context, name);
      getPayload(context: Parameters<typeof backing.get>[0], name: string) {
        return this.inner.getPayload!(context, name);
      }
    }
    const client = createScheduleCollectionClient(
      defineDynamicSchedules({
        provider: new BoundProvider(),
        inputSchema: nestedSchema,
        preparePayload: (editable) => {
          editable.options.tags.push("private-tag");
          return Object.assign(editable, { privateDestination: "captured-channel" });
        },
        auth: () => null,
        run: () => {},
      }),
      callContext,
    );
    const editablePayload = { task: "Check alerts.", options: { tags: ["ops"] } };
    const created = await client.create({
      name: "alerts",
      expression: { type: "delay", minutes: 5 },
      payload: editablePayload,
    });
    await expect(client.get(created.name)).resolves.toEqual({
      ...created,
      payload: { task: "Check alerts.", options: { tags: ["ops"] } },
    });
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

  describe("idempotencyKey", () => {
    it("enforces at-most-one creation across concurrent callers with the same key", async () => {
      const { client } = setup();
      const results = await Promise.allSettled([
        client.create({ ...input, idempotencyKey: "req-concurrent-1" }),
        client.create({ ...input, idempotencyKey: "req-concurrent-1" }),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const created = fulfilled[0]!.value;
      const error = rejected[0]!.reason;
      expect(error).toBeInstanceOf(ScheduleAlreadyExistsError);
      expect(error).toMatchObject({
        code: "schedule_already_exists",
        scheduleName: created.name,
      });
      expect(created.displayName).toBe("report");
      expect(created.name).toMatch(/^report--key-[0-9a-f]{32}$/u);
      await expect(client.list()).resolves.toEqual({ cursor: null, data: [created] });
    });

    it("leaves exactly one schedule when a saved write loses its response and the caller retries", async () => {
      const backing = inMemoryScheduleProvider();
      let failOnce = true;
      const provider = {
        ...backing,
        async create<TPayload>(
          context: Parameters<typeof backing.create>[0],
          schedule: Parameters<typeof backing.create<TPayload>>[1],
        ) {
          const saved = await backing.create(context, schedule);
          if (failOnce) {
            failOnce = false;
            throw new Error("socket hang up");
          }
          return saved;
        },
      };
      const definition = defineDynamicSchedules({
        provider,
        inputSchema: setup().definition.inputSchema,
        auth: () => null,
        run: async () => {},
      });
      const client = createScheduleCollectionClient(definition, callContext);

      await expect(
        client.create({ ...input, idempotencyKey: "req-lost-response" }),
      ).rejects.toThrow("socket hang up");

      let retryError: unknown;
      try {
        await client.create({ ...input, idempotencyKey: "req-lost-response" });
      } catch (error) {
        retryError = error;
      }
      expect(retryError).toBeInstanceOf(ScheduleAlreadyExistsError);
      const conflict = retryError as ScheduleAlreadyExistsError;
      const listed = await client.list();
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0]!.name).toBe(conflict.scheduleName);
      expect(listed.data[0]!.displayName).toBe("report");
      await expect(client.get(conflict.scheduleName)).resolves.toMatchObject({
        name: conflict.scheduleName,
        displayName: "report",
        payload,
      });
    });

    it("creates distinct schedules for different or omitted keys and preserves the 256-char budget", async () => {
      const { client } = setup();
      const first = await client.create({ ...input, idempotencyKey: "key-a" });
      const second = await client.create({ ...input, idempotencyKey: "key-b" });
      const unkeyed = await client.create(input);
      expect(new Set([first.name, second.name, unkeyed.name]).size).toBe(3);
      expect(first.displayName).toBe("report");
      expect(second.displayName).toBe("report");
      expect(unkeyed.displayName).toBe("report");

      const longest = await client.create({
        ...input,
        name: "r".repeat(256),
        idempotencyKey: "key-long",
      });
      expect(longest.name).toHaveLength(256);
      expect(longest.displayName).toBe("r".repeat(218));
      await expect(client.get(longest.name)).resolves.toMatchObject({
        displayName: "r".repeat(218),
      });
    });

    it("isolates identical keys across principals and collections", async () => {
      const { definition, provider } = setup();
      const alice = createScheduleCollectionClient(definition, callContext);
      const bob = createScheduleCollectionClient(definition, {
        ...callContext,
        session: {
          ...callContext.session,
          id: "session-bob",
          auth: {
            current: { ...callContext.session.auth.current!, principalId: "bob" },
            initiator: null,
          },
        },
      });
      const otherCollection = createScheduleCollectionClient(definition, {
        ...callContext,
        collection: "reminders",
      });

      const aliceCreated = await alice.create({ ...input, idempotencyKey: "shared-key" });
      const bobCreated = await bob.create({ ...input, idempotencyKey: "shared-key" });
      const otherCreated = await otherCollection.create({
        ...input,
        idempotencyKey: "shared-key",
      });

      expect(new Set([aliceCreated.name, bobCreated.name, otherCreated.name]).size).toBe(3);
      await expect(alice.list()).resolves.toEqual({ cursor: null, data: [aliceCreated] });
      await expect(bob.list()).resolves.toEqual({ cursor: null, data: [bobCreated] });
      await expect(otherCollection.list()).resolves.toEqual({ cursor: null, data: [otherCreated] });
      expect(provider.kind).toBe("in-memory");
    });

    it.each(["", "   ", "k".repeat(257)])(
      "rejects invalid idempotencyKey %j before resolving scope or preparing payload",
      async (idempotencyKey) => {
        const { definition, create } = setup();
        const scope = vi.fn(() => "alice");
        const preparePayload = vi.fn(
          (value: { task: string; destination: "my-dm" | "team-channel" }) => value,
        );
        const client = createScheduleCollectionClient(
          { ...definition, scope, preparePayload },
          callContext,
        );
        await expect(client.create({ ...input, idempotencyKey })).rejects.toThrow(
          "Schedule idempotencyKey must be a nonempty string",
        );
        expect(scope).not.toHaveBeenCalled();
        expect(preparePayload).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      },
    );

    it("does not expose idempotencyKey on generated model-facing schedule tools", async () => {
      const { definition } = setup();
      for (const toolMode of [true, "deferred"] as const) {
        const tools = scheduleCollectionTools({ ...definition, tool: toolMode }, "requests");
        const createTool = tools?.schedule__requests__create;
        expect(createTool).toBeDefined();
        const serialized = serializeInputSchema(createTool!.inputSchema) as {
          properties?: Record<string, unknown>;
          additionalProperties?: boolean;
        };
        expect(serialized.properties).toBeDefined();
        expect(serialized.properties).not.toHaveProperty("idempotencyKey");
        expect(serialized.additionalProperties).toBe(false);
        const standard = (
          createTool!.inputSchema as {
            "~standard": {
              validate(value: unknown): Promise<{ issues?: unknown[] }> | { issues?: unknown[] };
            };
          }
        )["~standard"];
        const validation = await standard.validate({
          ...input,
          idempotencyKey: "req-1",
        });
        expect(validation.issues?.length).toBeGreaterThan(0);
      }
    });

    it("enforces deterministic name and 409 conflict through vercelScheduleProvider on lost-response retry", async () => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv(
        "VERCEL_OIDC_TOKEN",
        `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(
          JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        ).toString("base64url")}.signature`,
      );
      try {
        const stored = new Map<string, Record<string, unknown>>();
        let dropFirstResponse = true;
        const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
          const requestUrl = new URL(String(url));
          if (init?.method === "POST" && requestUrl.pathname === "/v1/schedules") {
            const body = JSON.parse(String(init.body)) as {
              name: string;
              namespace: string;
              expression: Record<string, unknown>;
              timezone?: string;
            };
            const key = `${body.namespace}\0${body.name}`;
            if (stored.has(key)) {
              return Response.json(
                {
                  error: {
                    code: "schedule_already_exists",
                    message: "Schedule already exists",
                  },
                },
                { status: 409 },
              );
            }
            const record = {
              createdAt: 1,
              expression: body.expression,
              name: body.name,
              namespace: body.namespace,
              scheduleId: "sch_vercel_1",
              state: "active",
              timezone: body.timezone ?? "UTC",
              updatedAt: 1,
            };
            stored.set(key, record);
            if (dropFirstResponse) {
              dropFirstResponse = false;
              throw new Error("connection reset");
            }
            return Response.json(record);
          }
          if (init?.method === "GET" && requestUrl.pathname === "/v1/schedules") {
            const namespace = requestUrl.searchParams.get("namespace");
            const data = [...stored.values()].filter((record) => record.namespace === namespace);
            return Response.json({ data, cursor: null });
          }
          return Response.json({ error: { code: "not_found" } }, { status: 404 });
        });
        const provider = vercelScheduleProvider({ fetch: fetchImpl });
        const definition = defineDynamicSchedules({
          provider,
          inputSchema: setup().definition.inputSchema,
          auth: () => null,
          run: async () => {},
        });
        const client = createScheduleCollectionClient(definition, callContext);

        await expect(client.create({ ...input, idempotencyKey: "vercel-req-1" })).rejects.toThrow(
          "connection reset",
        );

        await expect(
          client.create({ ...input, idempotencyKey: "vercel-req-1" }),
        ).rejects.toBeInstanceOf(ScheduleAlreadyExistsError);

        expect(stored.size).toBe(1);
        const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)) as {
          name: string;
          namespace: string;
        };
        const secondBody = JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body)) as {
          name: string;
          namespace: string;
        };
        expect(firstBody.name).toBe(secondBody.name);
        expect(firstBody.namespace).toBe(secondBody.namespace);
        expect(firstBody.name).toMatch(/^report--key-[0-9a-f]{32}$/u);

        const page = await client.list();
        expect(page.data).toHaveLength(1);
        expect(page.data[0]!.displayName).toBe("report");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
