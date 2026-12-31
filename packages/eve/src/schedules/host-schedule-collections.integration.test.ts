import { symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveApprovalPolicy } from "#approval/definition.js";
import { scheduleCollectionTools } from "#schedules/tools/collection.js";
import { loadContext } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { installWorkflowHost } from "#hosts/workflow/runtime/workflow-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { defineDynamicSchedules, schedules as scheduleClient } from "#public/schedules/index.js";
import { inMemoryScheduleProvider } from "#public/schedules/testing.js";
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "#shared/standard-schema.js";
import type { ScheduleRecord } from "#schedules/subscription.js";
import { buildStaticManifest } from "#compiler/build-manifest.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  resolveSessionAgentFromSource,
  type RuntimeDiskCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import {
  readScheduleCollectionSource,
  stampScheduleCollectionSource,
} from "#shared/schedule-collection-definition.js";

installWorkflowHost();

const createAppRoot = useTemporaryAppRoots();
const alice = {
  attributes: {},
  authenticator: "fixture",
  principalId: "alice",
  principalType: "user",
};

const collection = (description: string) =>
  [
    'import { defineDynamicSchedules } from "eve/schedules";',
    'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
    'import { z } from "zod";',
    "const inputSchema = z.object({ text: z.string() });",
    `export default defineDynamicSchedules({ description: ${JSON.stringify(description)}, tool: true, provider: inMemoryScheduleProvider(), inputSchema, auth: () => null, run: async () => {} });`,
  ].join("\n");

const scopedCollection = (scopeName: string) =>
  [
    'import { defineDynamicSchedules } from "eve/schedules";',
    'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
    'import { z } from "zod";',
    `export default defineDynamicSchedules({ tool: true, provider: inMemoryScheduleProvider(), inputSchema: z.object({ text: z.string() }), scopes: { ${scopeName}: { resolve: () => ["${scopeName}", "1"], id: "shared-wakes", description: "the ${scopeName} scope" } }, auth: () => null, run: async () => {} });`,
  ].join("\n");

async function compiledApp(
  packageName: string,
  schedules: readonly string[],
  scoped?: { readonly name: string; readonly scope: string },
) {
  const app = await createAppRoot(`eve-host-schedules-${packageName}-`, {
    packageName,
    files: {
      "agent/agent.mjs":
        'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
      "agent/instructions.md": "You are a precise assistant.",
      ...(scoped !== undefined && {
        [`agent/schedules/${scoped.name}.mjs`]: scopedCollection(scoped.scope),
      }),
      ...Object.fromEntries(
        schedules.map((name) => [
          `agent/schedules/${name}.mjs`,
          collection(`${packageName}'s ${name}`),
        ]),
      ),
    },
  });
  await symlink(
    dirname(createRequire(import.meta.url).resolve("zod/package.json")),
    join(app.appRoot, "node_modules", "zod"),
    "junction",
  );
  await buildStaticManifest({ startPath: app.appRoot });
  return app.appRoot;
}

const load = (source: RuntimeDiskCompiledArtifactsSource) =>
  withRuntimeSession(createRuntimeSession("host-schedules"), () =>
    resolveSessionAgentFromSource({ compiledArtifactsSource: source }),
  );

describe("schedule collections of a bundle served by another deployment", () => {
  it("run the host's definitions, matched by name, and leave the bundle's own agent alone", async () => {
    const hostRoot = await compiledApp("shared-service", ["wake", "crons"]);
    const botRoot = await compiledApp("builder", ["wake", "orphan"]);
    const host: RuntimeDiskCompiledArtifactsSource = {
      appRoot: hostRoot,
      kind: "disk",
    };
    const bot: RuntimeDiskCompiledArtifactsSource = {
      appRoot: botRoot,
      kind: "disk",
    };

    const alone = await load(bot);
    const aloneWake = resolveInlineScheduleCollections(
      alone.config?.schedules,
      alone.config?.name ?? "agent",
    ).find(({ name }) => name === "wake");
    expect(readScheduleCollectionSource(aloneWake!.definition)?.application).toBe("builder");

    const served = await load({ ...bot, scheduleCollectionsSource: host });
    const schedules = resolveInlineScheduleCollections(
      served.config?.schedules,
      served.config?.name ?? "agent",
    );
    const wake = schedules.find(({ name }) => name === "wake");

    expect(served.config?.name ?? "agent").toBe("builder");
    expect(readScheduleCollectionSource(wake!.definition)).toMatchObject({
      application: "shared-service",
      collection: "wake",
    });
    expect(wake!.offersTools).toBe(true);
    expect(schedules.map(({ name }) => name)).toEqual(["wake"]);
    expect(
      getRuntimeCompiledArtifactsCacheKey({ ...bot, scheduleCollectionsSource: host }),
    ).not.toBe(getRuntimeCompiledArtifactsCacheKey(bot));
  });

  it("arm a wake through schedule__wake__create on the host's definition, named scope from the host", async () => {
    const hostRoot = await compiledApp("shared-service", ["wake"]);
    const botRoot = await compiledApp("builder", ["wake"]);
    const host: RuntimeDiskCompiledArtifactsSource = {
      appRoot: hostRoot,
      kind: "disk",
    };
    const served = await load({
      appRoot: botRoot,
      kind: "disk",
      scheduleCollectionsSource: host,
    });
    const wake = resolveInlineScheduleCollections(
      served.config?.schedules,
      served.config?.name ?? "agent",
    ).find(({ name }) => name === "wake")!;
    expect(wake.namedScope).toBeUndefined();
    const hostAgent = await load(host);
    const hostWake = resolveInlineScheduleCollections(
      hostAgent.config?.schedules,
      hostAgent.config?.name ?? "agent",
    ).find(({ name }) => name === "wake")!;

    const runtime = await createTestRuntime();
    await runtime.runAsSession(undefined, async () => {
      loadContext().set(AuthKey, alice);
      const tools = scheduleCollectionTools(wake.definition, "wake");
      expect(Object.keys(tools ?? {})).toContain("schedule__wake__create");
      const create: {
        approval: Parameters<typeof resolveApprovalPolicy>[0];
        execute(input: unknown, ctx: never): Promise<unknown>;
      } = tools!.schedule__wake__create! as never;
      const input = {
        name: "ping",
        expression: { type: "delay", minutes: 1 },
        payload: { text: "hi" },
      };
      await resolveApprovalPolicy(create.approval)({
        callId: "arm",
        session: { auth: { current: alice, initiator: alice } },
        toolInput: input,
        toolName: "schedule__wake__create",
      } as never);
      const created = (await create.execute(input, { callId: "arm" } as never)) as ScheduleRecord;
      const listed = await (await scheduleClient(wake.definition as never)).list();
      expect(listed.data.map(({ name }) => name)).toEqual([created.name]);
      const onHost = await (await scheduleClient(hostWake.definition as never)).list();
      expect(onHost.data.map(({ name }) => name)).toEqual([created.name]);
    });
  });

  it("take the named scope from the host's collection, the one whose definition runs", async () => {
    const hostRoot = await compiledApp("shared-service", [], { name: "wakes", scope: "shared" });
    const botRoot = await compiledApp("builder", [], { name: "wakes", scope: "personal" });
    const host: RuntimeDiskCompiledArtifactsSource = {
      appRoot: hostRoot,
      kind: "disk",
    };
    const served = await load({
      appRoot: botRoot,
      kind: "disk",
      scheduleCollectionsSource: host,
    });
    const [wakes] = resolveInlineScheduleCollections(
      served.config?.schedules,
      served.config?.name ?? "agent",
    );
    expect(wakes).toMatchObject({
      name: "shared-wakes",
      namedScope: { name: "shared", description: "the shared scope" },
    });
    expect(wakes!.offersTools).toBe(true);
  });

  it("refuse a host source that itself names a host source", async () => {
    const root = await compiledApp("nested", ["wake"]);
    const inner: RuntimeDiskCompiledArtifactsSource = {
      appRoot: root,
      kind: "disk",
    };
    await expect(
      load({ ...inner, scheduleCollectionsSource: { ...inner, scheduleCollectionsSource: inner } }),
    ).rejects.toThrow("cannot itself name a scheduleCollectionsSource");
  });

  it("validates transforming non-Zod Standard Schema payloads only once during create and update preparation", async () => {
    let validations = 0;
    const transformingSchema: StandardSchemaV1<{ count: string }, { count: number }> &
      StandardJSONSchemaV1<{ count: string }, { count: number }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        jsonSchema: {
          input: () => ({
            type: "object",
            properties: { count: { type: "string" } },
            required: ["count"],
          }),
          output: () => ({
            type: "object",
            properties: { count: { type: "number" } },
            required: ["count"],
          }),
        },
        validate(value) {
          validations += 1;
          if (typeof value !== "object" || value === null || Array.isArray(value)) {
            return { issues: [{ message: "Expected object" }] };
          }
          const rawCount = (value as { count?: unknown }).count;
          if (typeof rawCount !== "string") {
            return { issues: [{ message: "Expected numeric string", path: ["count"] }] };
          }
          const parsed = Number(rawCount);
          if (!Number.isFinite(parsed)) {
            return { issues: [{ message: "Expected numeric string", path: ["count"] }] };
          }
          return { value: { count: parsed } };
        },
      },
    };
    const provider = inMemoryScheduleProvider();
    const definition = defineDynamicSchedules({
      auth: () => null,
      id: "transforming-wakes",
      inputSchema: transformingSchema,
      provider,
      run: async () => {},
      tool: true,
    });
    stampScheduleCollectionSource(definition, {
      application: "test-app",
      collection: "transforming-wakes",
      logicalPath: "schedules/transform.ts",
      sourceId: "test:transform",
    });

    const runtime = await createTestRuntime();
    await runtime.runAsSession(undefined, async () => {
      loadContext().set(AuthKey, alice);
      const tools = scheduleCollectionTools(definition, "transform")!;
      const create: {
        approval: Parameters<typeof resolveApprovalPolicy>[0];
        execute(input: unknown, ctx: never): Promise<ScheduleRecord>;
      } = tools.schedule__transform__create! as never;
      const update: {
        approval: Parameters<typeof resolveApprovalPolicy>[0];
        execute(input: unknown, ctx: never): Promise<ScheduleRecord>;
      } = tools.schedule__transform__update! as never;

      const createInput = {
        name: "ping",
        expression: { type: "delay", minutes: 1 },
        payload: { count: "42" },
      };
      const createDecision = await resolveApprovalPolicy(create.approval)({
        callId: "create-1",
        session: { auth: { current: alice, initiator: alice } },
        toolInput: createInput,
        toolName: "schedule__transform__create",
      } as never);
      expect(createDecision).toBe("user-approval");
      expect(validations).toBe(1);

      const created = await create.execute(createInput, { callId: "create-1" } as never);
      const storedAfterCreate = await (await scheduleClient(definition as never)).get(created.name);
      expect(storedAfterCreate?.payload).toEqual({ count: 42 });

      const updateInput = { name: created.name, payload: { count: "99" } };
      const beforeUpdateApproval = validations;
      const updateDecision = await resolveApprovalPolicy(update.approval)({
        callId: "update-1",
        session: { auth: { current: alice, initiator: alice } },
        toolInput: updateInput,
        toolName: "schedule__transform__update",
      } as never);
      expect(updateDecision).toBe("user-approval");
      expect(validations).toBe(beforeUpdateApproval + 1);

      await update.execute(updateInput, { callId: "update-1" } as never);
      const storedAfterUpdate = await (await scheduleClient(definition as never)).get(created.name);
      expect(storedAfterUpdate?.payload).toEqual({ count: 99 });
    });
  });
});
