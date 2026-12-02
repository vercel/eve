import { symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveApprovalPolicy } from "#approval/definition.js";
import { scheduleCollectionTools } from "#context/schedule-collection-tools.js";
import { loadContext } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { installWorkflowHost } from "#execution/workflow-host/host.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { schedules as scheduleClient } from "#public/schedules/index.js";
import type { ScheduleRecord } from "#public/schedules/subscription.js";
import { compileAgent } from "#compiler/compile-agent.js";
import { resolvePackageSourceFilePath } from "#internal/application/package.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeDiskCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { createRuntimeSession, withRuntimeSession } from "#runtime/sessions/runtime-session.js";
import { declared } from "#runtime/types.js";
import { readScheduleCollectionSource } from "#shared/schedule-collection-definition.js";

installWorkflowHost();

const createAppRoot = useTemporaryAppRoots();
const alice = {
  attributes: {},
  authenticator: "fixture",
  principalId: "alice",
  principalType: "user",
};
const moduleMapLoaderPath = resolvePackageSourceFilePath(
  "src/internal/authored-module-map-loader.ts",
);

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
  await compileAgent({ startPath: app.appRoot });
  return app.appRoot;
}

const load = (source: RuntimeDiskCompiledArtifactsSource) =>
  withRuntimeSession(createRuntimeSession("host-schedules"), () =>
    getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
  );

describe("schedule collections of a bundle served by another deployment", () => {
  it("run the host's definitions, matched by name, and leave the bundle's own agent alone", async () => {
    const hostRoot = await compiledApp("shared-service", ["wake", "crons"]);
    const botRoot = await compiledApp("builder", ["wake", "orphan"]);
    const host: RuntimeDiskCompiledArtifactsSource = {
      appRoot: hostRoot,
      kind: "disk",
      moduleMapLoaderPath,
    };
    const bot: RuntimeDiskCompiledArtifactsSource = {
      appRoot: botRoot,
      kind: "disk",
      moduleMapLoaderPath,
    };

    const alone = await load(bot);
    const aloneWake = declared(alone.resolvedAgent, "schedules").find(
      ({ name }) => name === "wake",
    );
    expect(readScheduleCollectionSource(aloneWake!.definition)?.application).toBe("builder");

    const served = await load({ ...bot, scheduleCollectionsSource: host });
    const schedules = declared(served.resolvedAgent, "schedules");
    const wake = schedules.find(({ name }) => name === "wake");

    expect(served.resolvedAgent.config?.name).toBe("builder");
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
      moduleMapLoaderPath,
    };
    const served = await load({
      appRoot: botRoot,
      kind: "disk",
      moduleMapLoaderPath,
      scheduleCollectionsSource: host,
    });
    const wake = declared(served.resolvedAgent, "schedules").find(({ name }) => name === "wake")!;
    expect(wake.namedScope).toBeUndefined();
    const hostWake = declared((await load(host)).resolvedAgent, "schedules").find(
      ({ name }) => name === "wake",
    )!;

    const runtime = await createTestRuntime({ modules: [] });
    await runtime.runAsSession(undefined, async () => {
      loadContext().set(AuthKey, alice);
      const tools = scheduleCollectionTools(wake.definition, "wake");
      expect(Object.keys(tools ?? {})).toContain("schedule__wake__create");
      const create = tools!.schedule__wake__create! as unknown as {
        approval: Parameters<typeof resolveApprovalPolicy>[0];
        execute(input: unknown, ctx: never): Promise<unknown>;
      };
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
      moduleMapLoaderPath,
    };
    const served = await load({
      appRoot: botRoot,
      kind: "disk",
      moduleMapLoaderPath,
      scheduleCollectionsSource: host,
    });
    const [wakes] = declared(served.resolvedAgent, "schedules");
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
      moduleMapLoaderPath,
    };
    await expect(
      load({ ...inner, scheduleCollectionsSource: { ...inner, scheduleCollectionsSource: inner } }),
    ).rejects.toThrow("cannot itself name a scheduleCollectionsSource");
  });
});
