import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { loadContext } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { schedules as scheduleClient } from "#public/schedules/index.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { compileAgent } from "#compiler/compile-agent.js";
import { getResolvedRuntimeAgentNode } from "#compiler/resolve/graph.js";
import { installWorkflowHost } from "#hosts/workflow/host/host.js";
import type { RuntimeDiskCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { declared } from "#compiler/types.js";
import { readScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

installWorkflowHost();

const createAppRoot = useTemporaryAppRoots();

const collectionSource = [
  'import { defineDynamicSchedules } from "eve/schedules";',
  'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
  'import { z } from "zod";',
  "export default defineDynamicSchedules({ tool: true, provider: inMemoryScheduleProvider(), inputSchema: z.object({ text: z.string() }), auth: () => null, run: async () => {} });",
].join("\n");

const alice = {
  attributes: {},
  authenticator: "fixture",
  principalId: "alice",
  principalType: "user",
};

const agentSource =
  'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });';

async function workspaceRoot(files: Readonly<Record<string, string>>): Promise<string> {
  const { appRoot } = await createAppRoot("eve-multi-app-schedules-", {
    packageName: "bots-workspace",
    files,
  });
  await symlink(
    dirname(createRequire(import.meta.url).resolve("zod/package.json")),
    join(appRoot, "node_modules", "zod"),
    "junction",
  );
  return appRoot;
}

function botFiles(bot: string, schedules: Readonly<Record<string, string>>) {
  return {
    [`bots/${bot}/agent.mjs`]: agentSource,
    [`bots/${bot}/instructions.md`]: "You are a precise assistant.",
    ...Object.fromEntries(
      Object.entries(schedules).map(([name, source]) => [
        `bots/${bot}/schedules/${name}.mjs`,
        source,
      ]),
    ),
  };
}

async function installSharedPackage(root: string): Promise<void> {
  const packageRoot = join(root, "node_modules", "shared-kit");
  await mkdir(packageRoot, { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "shared-kit",
      type: "module",
      exports: { "./wake": "./wake.mjs" },
    }),
  );
  await writeFile(join(packageRoot, "wake.mjs"), collectionSource);
}

const loadSource = (source: RuntimeDiskCompiledArtifactsSource) =>
  withRuntimeSession(createRuntimeSession("multi-app-schedules"), () =>
    getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
  );

const load = (appRoot: string) => loadSource({ appRoot, kind: "disk" });

describe("schedule collections of several apps compiled in one process", () => {
  it("compile identical authored schedule modules in apps that share a package root", async () => {
    const root = await workspaceRoot({
      ...botFiles("bot-a", { crons: collectionSource }),
      ...botFiles("bot-b", { crons: collectionSource }),
    });

    const crons = async (bot: string) => {
      const { graph } = await compileAgent({ startPath: join(root, "bots", bot) });
      return declared(getResolvedRuntimeAgentNode(graph).agent, "schedules").find(
        ({ name }) => name === "crons",
      )!.definition;
    };
    const first = await crons("bot-a");
    const second = await crons("bot-b");

    expect(second).not.toBe(first);
    expect(readScheduleCollectionSource(first)?.application).toBe("bot-a");
    expect(readScheduleCollectionSource(second)?.application).toBe("bot-b");
  });

  it("compile and load apps that re-export one installed package's schedule collection", async () => {
    const root = await workspaceRoot({
      ...botFiles("bot-c", { wake: 'export { default } from "shared-kit/wake";' }),
      ...botFiles("bot-d", { wake: 'export { default } from "shared-kit/wake";' }),
    });
    await installSharedPackage(root);

    await compileAgent({ startPath: join(root, "bots/bot-c") });
    await compileAgent({ startPath: join(root, "bots/bot-d") });

    const definitionOf = async (bot: string) => {
      const bundle = await load(join(root, "bots", bot));
      return declared(bundle.resolvedAgent, "schedules").find(({ name }) => name === "wake")!
        .definition;
    };
    const definition = await definitionOf("bot-c");
    expect(await definitionOf("bot-d")).toBe(definition);
    expect(readScheduleCollectionSource(definition, "bot-c")).toMatchObject({
      application: "bot-c",
      collection: "wake",
    });
    expect(readScheduleCollectionSource(definition, "bot-d")).toMatchObject({
      application: "bot-d",
      collection: "wake",
    });
  });

  it("still reject one app exporting the same collection from two modules", async () => {
    const root = await workspaceRoot({
      ...botFiles("bot-e", {
        a: 'export { default } from "shared-kit/wake";',
        b: 'export { default } from "shared-kit/wake";',
      }),
    });
    await installSharedPackage(root);

    await expect(compileAgent({ startPath: join(root, "bots/bot-e") })).rejects.toThrow(
      "Schedule collection source identity does not match its compiled module.",
    );
  });
  it("arm a wake in the host's namespace when the host and the bot share one installed definition", async () => {
    const reexport = 'export { default } from "shared-kit/wake";';
    const root = await workspaceRoot({
      ...botFiles("shared-service", { wake: reexport }),
      ...botFiles("builder", { wake: reexport }),
    });
    await installSharedPackage(root);
    await compileAgent({ startPath: join(root, "bots/shared-service") });
    await compileAgent({ startPath: join(root, "bots/builder") });
    const host: RuntimeDiskCompiledArtifactsSource = {
      appRoot: join(root, "bots/shared-service"),
      kind: "disk",
    };
    const bot: RuntimeDiskCompiledArtifactsSource = {
      appRoot: join(root, "bots/builder"),
      kind: "disk",
    };

    const namespaceOf = async (source: RuntimeDiskCompiledArtifactsSource) => {
      const bundle = await loadSource(source);
      const wake = declared(bundle.resolvedAgent, "schedules").find(({ name }) => name === "wake")!;
      const provider = wake.definition.provider;
      const create = vi.spyOn(provider, "create");
      const runtime = await createTestRuntime();
      await runtime.runAsSession(undefined, async (ctx) => {
        ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
        loadContext().set(AuthKey, alice);
        await (
          await scheduleClient(wake.definition as never)
        ).create({
          expression: { type: "delay", minutes: 5 },
          name: "ping",
          payload: { text: "hi" },
        } as never);
      });
      const { namespace } = create.mock.calls[0]![0] as { namespace: string };
      create.mockRestore();
      return namespace;
    };

    const hostNamespace = await namespaceOf(host);
    const ownNamespace = await namespaceOf(bot);
    const mountedNamespace = await namespaceOf({ ...bot, scheduleCollectionsSource: host });

    expect(ownNamespace).not.toBe(hostNamespace);
    expect(mountedNamespace).toBe(hostNamespace);
  });
});
