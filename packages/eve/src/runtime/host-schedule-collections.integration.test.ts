import { describe, expect, it } from "vitest";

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

const createAppRoot = useTemporaryAppRoots();
const moduleMapLoaderPath = resolvePackageSourceFilePath(
  "src/internal/authored-module-map-loader.ts",
);

const collection = (description: string) =>
  [
    'import { defineDynamicSchedules } from "eve/schedules";',
    'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
    "const inputSchema = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
    `export default defineDynamicSchedules({ description: ${JSON.stringify(description)}, tool: true, provider: inMemoryScheduleProvider(), inputSchema, auth: () => null, run: async () => {} });`,
  ].join("\n");

async function compiledApp(packageName: string, schedules: readonly string[]) {
  const app = await createAppRoot(`eve-host-schedules-${packageName}-`, {
    packageName,
    files: {
      "agent/agent.mjs":
        'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
      "agent/instructions.md": "You are a precise assistant.",
      ...Object.fromEntries(
        schedules.map((name) => [
          `agent/schedules/${name}.mjs`,
          collection(`${packageName}'s ${name}`),
        ]),
      ),
    },
  });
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
