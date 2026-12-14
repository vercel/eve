import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import { vercelScheduleProvider } from "#schedules/providers/vercel.js";
import {
  defineDynamicSchedules,
  type DynamicSchedulesRunArgs,
  type ScheduleOperation,
  type ScheduleProvider,
} from "#schedules/subscription.js";
import {
  createScheduleCollectionClient,
  type ScheduleBoundCallContext,
} from "#schedules/runtime/collection-client.js";
import { dispatchScheduledOccurrence } from "#schedules/runtime/dispatch-occurrence.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";

const bundle = { compiledArtifactsSource: {}, graph: { root: { channels: [] } } } as never;
const ctx = new ContextContainer();
const callContext: ScheduleBoundCallContext = {
  abortSignal: new AbortController().signal,
  application: "fixture",
  collection: "requests",
  channel: { kind: "unknown", metadata: {} },
  ctx,
  session: {
    id: "session-alice",
    auth: {
      current: {
        attributes: {},
        authenticator: "test",
        principalId: "alice",
        principalType: "user",
      },
      initiator: null,
    },
  },
};
const expression = { type: "cron" as const, cron: "0 9 * * *" };

function setup(
  provider: ScheduleProvider,
  run: (args: DynamicSchedulesRunArgs<{ task: string }>) => Promise<void>,
) {
  const scope = vi.fn((_context: { readonly operation: ScheduleOperation }) => ["team", "billing"]);
  const definition = defineDynamicSchedules({
    provider,
    tool: false,
    inputSchema: z.object({ task: z.string() }).strict(),
    scope,
    auth: () => ({ attributes: {} }),
    run,
  });
  return { client: createScheduleCollectionClient(definition, callContext), definition, scope };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the schedule handle an occurrence callback receives", () => {
  it.each([
    ["disable", { state: "inactive" }],
    ["delete", null],
  ] as const)(
    "%ss only the schedule that fired, without asking scope",
    async (operation, expected) => {
      const { client, scope } = setup(
        inMemoryScheduleProvider(),
        async ({ schedule }) => await schedule[operation](),
      );
      const fired = await client.create({ name: "fired", expression, payload: { task: "a" } });
      const other = await client.create({ name: "other", expression, payload: { task: "b" } });
      ctx.set(SessionAgentKey, fromCompiledBundle(bundle));
      scope.mockClear();

      await client.invoke(fired.name);

      expect(scope.mock.calls.map(([call]) => call.operation)).toEqual(["invoke"]);
      const after = await client.get(fired.name);
      if (expected === null) expect(after).toBeNull();
      else expect(after).toMatchObject(expected);
      await expect(client.get(other.name)).resolves.toMatchObject({ state: "active" });
    },
  );

  it("delivers a schedule created outside a turn when it is invoked inside a turn", async () => {
    const run = vi.fn(async () => {});
    const { definition } = setup(inMemoryScheduleProvider(), run);
    const route = createScheduleCollectionClient(definition, {
      ...callContext,
      ctx: new ContextContainer(),
      outOfTurn: true,
    });
    const created = await route.create({ name: "fired", expression, payload: { task: "a" } });
    const turnCtx = new ContextContainer();
    turnCtx.set(SessionAgentKey, fromCompiledBundle(bundle));
    const inTurn = createScheduleCollectionClient(definition, { ...callContext, ctx: turnCtx });

    await inTurn.invoke(created.name);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("hands the provider the scope the schedule was created in when an occurrence fires", async () => {
    const inner = inMemoryScheduleProvider();
    const scopes: unknown[] = [];
    const provider: ScheduleProvider = {
      ...inner,
      disable: async (context, name) => {
        scopes.push(context.scope);
        return await inner.disable(context, name);
      },
    };
    const { client } = setup(provider, async ({ schedule }) => await schedule.disable());
    const fired = await client.create({ name: "fired", expression, payload: { task: "a" } });
    const context = new ContextContainer();
    context.set(SessionAgentKey, fromCompiledBundle(bundle));

    await contextStorage.run(context, () => client.invoke(fired.name));

    expect(scopes).toEqual([["team", "billing"]]);
  });

  it("addresses the Vercel schedule in the namespace its creator wrote it to", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv(
      "VERCEL_OIDC_TOKEN",
      `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(
        JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
      ).toString("base64url")}.signature`,
    );
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      Response.json({
        createdAt: 1,
        expression,
        name: init?.body ? JSON.parse(String(init.body)).name : "fired",
        scheduleId: "sch_1",
        state: "active",
        timezone: "UTC",
        updatedAt: 2,
      }),
    );
    const { client, definition } = setup(
      vercelScheduleProvider({ fetch: fetchImpl }),
      async ({ schedule }) => {
        await schedule.disable();
        await schedule.delete();
      },
    );
    const created = await client.create({ name: "fired", expression, payload: { task: "a" } });
    const stored = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));

    await dispatchScheduledOccurrence({
      bundle,
      runtime: {} as never,
      collection: "requests",
      definition,
      occurrence: {
        collection: "requests",
        executionId: "exec-1",
        name: created.name,
        scheduleId: created.scheduleId,
        scheduledAt: "2026-09-29T19:00:00Z",
      },
      payload: stored.payload.payload,
    });

    const requests = fetchImpl.mock.calls.slice(1).map(([url, init]) => {
      const { pathname, searchParams } = new URL(String(url));
      return { method: init?.method, pathname, namespace: searchParams.get("namespace") };
    });
    expect(requests).toEqual([
      {
        method: "POST",
        pathname: `/v1/schedules/${created.name}/disable`,
        namespace: stored.namespace,
      },
      { method: "DELETE", pathname: `/v1/schedules/${created.name}`, namespace: stored.namespace },
    ]);
  });
});
