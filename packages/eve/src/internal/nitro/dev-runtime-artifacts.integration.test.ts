import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type { CompileAgentResult } from "#compiler/compile-agent.js";
import { compileAgent } from "#compiler/compile-agent.js";
import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_COMPATIBILITY_MANIFEST_KIND,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "#compiler/extension-compatibility.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { useTemporaryDirectories } from "#internal/testing/use-temporary-app-roots.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { createRuntimeSession, withRuntimeSession } from "#runtime/sessions/runtime-session.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import {
  activateDevelopmentGeneration,
  stageDevelopmentGeneration,
} from "#internal/nitro/development-generation.js";
import { resolveLocalWorkflowWorldDataDirectory } from "#internal/workflow/local-world-data-directory.js";
import {
  activateDevelopmentRuntimeArtifactsSnapshot as activateSnapshot,
  pruneDevelopmentRuntimeArtifactsSnapshots,
  readDevelopmentRuntimeArtifactsSnapshotRoot,
  readDevelopmentRuntimeArtifactsRevision,
  resolveDevelopmentRuntimeArtifactsPointerPath,
  stageDevelopmentRuntimeArtifactsSnapshot,
  type DevelopmentRuntimeArtifactsSnapshot,
} from "#internal/nitro/dev-runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";

const createScratchDirectory = useTemporaryDirectories();

async function markSnapshotMaterialized(
  snapshot: DevelopmentRuntimeArtifactsSnapshot,
): Promise<DevelopmentRuntimeArtifactsSnapshot> {
  const compileRoot = join(snapshot.runtimeAppRoot, ".eve", "compile");
  const moduleMap = "authored-modules/test-module-map.mjs";
  await mkdir(join(compileRoot, "authored-modules"), { recursive: true });
  await writeFile(join(compileRoot, moduleMap), "export const moduleMap = { nodes: {} };\n");
  await writeFile(
    join(compileRoot, "authored-modules.json"),
    `${JSON.stringify({ fingerprint: "test", moduleMap, version: 3 })}\n`,
  );
  return snapshot;
}

async function createNextStyleImportSnapshotFixture(): Promise<{ readonly appRoot: string }> {
  const appRoot = await createScratchDirectory("eve-dev-runtime-next-imports-");
  const agentRoot = join(appRoot, "agent");
  const compileDirectoryPath = join(appRoot, ".eve", "compile");
  const moduleMapPath = join(compileDirectoryPath, "module-map.mjs");

  await mkdir(agentRoot, { recursive: true });
  await mkdir(join(agentRoot, "tools"), { recursive: true });
  await mkdir(join(appRoot, "node_modules"), { recursive: true });
  await mkdir(join(appRoot, "src", "features", "editor", "eve"), { recursive: true });
  await mkdir(compileDirectoryPath, { recursive: true });
  await writeFile(join(appRoot, "package.json"), '{"name":"next-agent","type":"module"}\n');
  await symlink(resolve(import.meta.dirname, "../../.."), join(appRoot, "node_modules", "eve"));
  await writeFile(
    join(appRoot, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/*": ["./src/*"],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(agentRoot, "agent.ts"),
    [
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(agentRoot, "model-router.ts"),
    [
      "export function createEveModelRouter(auth: string) {",
      "  return `router:${auth}`;",
      "}",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(appRoot, "src", "features", "editor", "eve", "auth-session.ts"),
    'export const authSessionAuth = "session-auth";\n',
  );
  await writeFile(
    join(agentRoot, "tools", "routed.ts"),
    [
      'import { defineTool } from "eve/tools";',
      'import { createEveModelRouter } from "../model-router";',
      'import { authSessionAuth } from "@/features/editor/eve/auth-session";',
      "",
      "export const routed = createEveModelRouter(authSessionAuth);",
      "",
      "export default defineTool({",
      '  description: "Return the routed session auth value.",',
      '  inputSchema: { type: "object", properties: {}, additionalProperties: false },',
      "  async execute() { return routed; },",
      "});",
      "",
    ].join("\n"),
  );
  await writeFile(join(agentRoot, "instructions.md"), "Use the routed model.\n");

  const compileResult = await compileAgent({ startPath: appRoot });

  const generation = await stageDevelopmentGeneration({
    ...compileResult,
    paths: { ...compileResult.paths, compileDirectoryPath, moduleMapPath },
    project: { appRoot },
  } as CompileAgentResult);
  await activateDevelopmentGeneration({ appRoot, generation });

  return { appRoot };
}

describe("development runtime artifact snapshots", () => {
  it("stages snapshots without moving the latest runtime pointer", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-artifacts-stage-");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(
      join(compileDirectoryPath, "compiled-agent-manifest.json"),
      `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    expect(
      readDevelopmentRuntimeArtifactsSnapshotRoot(
        resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
      ),
    ).toBeUndefined();
    expect(readDevelopmentRuntimeArtifactsRevision(appRoot)).toEqual({
      revision: appRoot,
    });
    await expect(readFile(join(snapshot.snapshotRoot, "generation.json"), "utf8")).resolves.toBe(
      `${JSON.stringify({ runtimeAppRoot: snapshot.runtimeAppRoot })}\n`,
    );

    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized(snapshot),
    });

    expect(readDevelopmentRuntimeArtifactsRevision(appRoot)).toEqual({
      revision: snapshot.runtimeAppRoot,
    });
  });

  it("stages package-less flat markdown agents with generated runtime package metadata", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-flat-package-less-");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");

    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, "instructions.md"), "You are a precise assistant.\n");
    await writeFile(
      join(compileDirectoryPath, "compiled-agent-manifest.json"),
      `${JSON.stringify({ agentRoot: appRoot, appRoot }, null, 2)}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    expect(existsSync(join(snapshot.runtimeAppRoot, "instructions.md"))).toBe(false);
    await expect(
      readFile(join(snapshot.runtimeAppRoot, "package.json"), "utf8").then(
        (source) => JSON.parse(source) as Record<string, unknown>,
      ),
    ).resolves.toEqual({
      private: true,
      type: "module",
    });
  });

  it("copies package metadata without retaining the app source tree", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-generated-output-");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(join(appRoot, ".devtools"), { recursive: true });
    await mkdir(join(appRoot, "node_modules", "heavy-package"), { recursive: true });
    await mkdir(join(appRoot, ".next", "cache"), { recursive: true });
    await mkdir(join(appRoot, ".generated", "compiled"), { recursive: true });
    await mkdir(join(appRoot, ".workflow-data"), { recursive: true });
    await mkdir(join(appRoot, ".workflow-vitest"), { recursive: true });
    await mkdir(join(appRoot, "build"), { recursive: true });
    await mkdir(join(appRoot, "dist"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, ".env"), "SECRET=default\n");
    await writeFile(join(appRoot, ".env.local"), "SECRET=local\n");
    await writeFile(join(appRoot, ".env.example"), "SECRET=example\n");
    await writeFile(join(appRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(join(appRoot, ".devtools", "generations.json"), "{}\n");
    await writeFile(join(appRoot, "node_modules", "heavy-package", "index.js"), "export {}\n");
    await writeFile(join(appRoot, ".next", "cache", "webpack.bin"), "cache\n");
    await writeFile(join(appRoot, ".generated", "compiled", "bundle.js"), "generated\n");
    await writeFile(join(appRoot, ".workflow-data", "world.db"), "");
    await writeFile(join(appRoot, ".workflow-vitest", "steps.mjs"), "export {}\n");
    await writeFile(join(appRoot, "build", "server.js"), "build\n");
    await writeFile(join(appRoot, "dist", "index.js"), "dist\n");
    await writeFile(manifestPath, `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    await expect(readFile(join(snapshot.runtimeAppRoot, "package.json"), "utf8")).resolves.toBe(
      '{"type":"module"}\n',
    );
    expect(existsSync(join(snapshot.runtimeAppRoot, "agent"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".devtools"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, "node_modules", "eve"))).toBe(true);
    expect(existsSync(join(snapshot.runtimeAppRoot, "node_modules", "heavy-package"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".env"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".env.local"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".env.example"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".next"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".generated"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".workflow-data"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, ".workflow-vitest"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, "build"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, "dist"))).toBe(false);
  });

  it("mounts declared physical dependency directories into source snapshots", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-physical-dependency-");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const installedPackageRoot = join(appRoot, "node_modules", "@acme", "extension");
    const undeclaredPackageRoot = join(appRoot, "node_modules", "undeclared-package");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(installedPackageRoot, { recursive: true });
    await mkdir(undeclaredPackageRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(
      join(appRoot, "package.json"),
      `${JSON.stringify({
        dependencies: { "@acme/extension": "1.0.0" },
        type: "module",
      })}\n`,
    );
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(
      join(installedPackageRoot, "package.json"),
      '{"name":"@acme/extension","version":"1.0.0"}\n',
    );
    await writeFile(join(undeclaredPackageRoot, "package.json"), '{"name":"undeclared-package"}\n');
    await writeFile(
      join(compileDirectoryPath, "compiled-agent-manifest.json"),
      `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);
    const snapshotPackageRoot = join(snapshot.runtimeAppRoot, "node_modules", "@acme", "extension");

    await expect(lstat(snapshotPackageRoot).then((stats) => stats.isSymbolicLink())).resolves.toBe(
      true,
    );
    await expect(realpath(snapshotPackageRoot)).resolves.toBe(await realpath(installedPackageRoot));
    expect(existsSync(join(snapshot.runtimeAppRoot, "node_modules", "undeclared-package"))).toBe(
      false,
    );
  });

  it("mounts declared dependencies hoisted above the app root into source snapshots", async () => {
    const workspaceRoot = await createScratchDirectory("eve-dev-runtime-hoisted-dependency-");
    const appRoot = join(workspaceRoot, "agents", "support");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const hoistedPackageRoot = join(workspaceRoot, "node_modules", "@acme", "extension");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(hoistedPackageRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(
      join(workspaceRoot, "package.json"),
      '{"private":true,"workspaces":["agents/*"]}\n',
    );
    await writeFile(
      join(appRoot, "package.json"),
      `${JSON.stringify({
        dependencies: { "@acme/extension": "1.0.0" },
        type: "module",
      })}\n`,
    );
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(
      join(hoistedPackageRoot, "package.json"),
      '{"name":"@acme/extension","version":"1.0.0"}\n',
    );
    await writeFile(
      join(compileDirectoryPath, "compiled-agent-manifest.json"),
      `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    const acceptableMountLocations = [
      join(snapshot.runtimeAppRoot, "node_modules", "@acme", "extension"),
      join(snapshot.runtimeAppRoot, "..", "..", "node_modules", "@acme", "extension"),
    ];
    expect(acceptableMountLocations.some((location) => existsSync(location))).toBe(true);
  });

  it("mounts host-declared dependencies for bare agent roots without a package.json", async () => {
    const hostRoot = await createScratchDirectory("eve-dev-runtime-bare-agent-dependency-");
    const appRoot = join(hostRoot, "agents", "research");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const hostPackageRoot = join(hostRoot, "node_modules", "@acme", "extension");

    await mkdir(appRoot, { recursive: true });
    await mkdir(hostPackageRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(hostRoot, "pnpm-workspace.yaml"), "packages: []\n");
    await writeFile(
      join(hostRoot, "package.json"),
      `${JSON.stringify({
        dependencies: { "@acme/extension": "1.0.0" },
        type: "module",
      })}\n`,
    );
    await writeFile(join(appRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(
      join(hostPackageRoot, "package.json"),
      '{"name":"@acme/extension","version":"1.0.0"}\n',
    );
    await writeFile(
      join(compileDirectoryPath, "compiled-agent-manifest.json"),
      `${JSON.stringify({ agentRoot: appRoot, appRoot }, null, 2)}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    const acceptableMountLocations = [
      join(snapshot.runtimeAppRoot, "node_modules", "@acme", "extension"),
      join(snapshot.runtimeAppRoot, "..", "..", "node_modules", "@acme", "extension"),
    ];
    expect(acceptableMountLocations.some((location) => existsSync(location))).toBe(true);
  });

  it("prunes stale snapshots while preserving the active and recent snapshots", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-artifacts-prune-");
    const snapshotsRoot = join(appRoot, ".eve", "dev-runtime", "snapshots");
    const activeSnapshotRoot = join(snapshotsRoot, "active");
    const recentSnapshotRoot = join(snapshotsRoot, "recent");
    const retainedSnapshotRoot = join(snapshotsRoot, "retained");
    const staleSnapshotRoot = join(snapshotsRoot, "stale");
    const oldActiveTime = new Date(1_000);
    const now = 1_000_000;

    for (const snapshotRoot of [
      activeSnapshotRoot,
      recentSnapshotRoot,
      retainedSnapshotRoot,
      staleSnapshotRoot,
    ]) {
      await mkdir(snapshotRoot, { recursive: true });
      await writeFile(join(snapshotRoot, "marker.txt"), snapshotRoot);
    }
    await utimes(activeSnapshotRoot, oldActiveTime, oldActiveTime);
    await utimes(recentSnapshotRoot, new Date(now - 1_000), new Date(now - 1_000));
    await utimes(retainedSnapshotRoot, new Date(now - 20_000), new Date(now - 20_000));
    await utimes(staleSnapshotRoot, new Date(now - 30_000), new Date(now - 30_000));

    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized({
        runtimeAppRoot: join(activeSnapshotRoot, "source", "app"),
        snapshotRoot: activeSnapshotRoot,
        snapshotSourceRoot: join(activeSnapshotRoot, "source"),
        sourceRoot: appRoot,
      }),
    });
    await utimes(activeSnapshotRoot, oldActiveTime, oldActiveTime);

    await pruneDevelopmentRuntimeArtifactsSnapshots({
      appRoot,
      gracePeriodMs: 5_000,
      now,
      retainCount: 2,
    });

    await expect(readdir(snapshotsRoot)).resolves.toEqual(
      expect.arrayContaining(["active", "recent", "retained"]),
    );
    expect(existsSync(staleSnapshotRoot)).toBe(false);
  });

  it("records when the active generation is superseded", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-activated-retention-");
    const snapshotsRoot = join(appRoot, ".eve", "dev-runtime", "snapshots");
    const firstSnapshotRoot = join(snapshotsRoot, "first");
    const nextSnapshotRoot = join(snapshotsRoot, "next");

    for (const snapshotRoot of [firstSnapshotRoot, nextSnapshotRoot]) {
      await mkdir(snapshotRoot, { recursive: true });
    }
    const createSnapshot = (snapshotRoot: string) => ({
      runtimeAppRoot: join(snapshotRoot, "source"),
      snapshotRoot,
      snapshotSourceRoot: join(snapshotRoot, "source"),
      sourceRoot: appRoot,
    });
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized(createSnapshot(firstSnapshotRoot)),
    });
    const beforeRetirement = Date.now();
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized(createSnapshot(nextSnapshotRoot)),
    });
    const afterRetirement = Date.now();

    const retirement = JSON.parse(
      await readFile(join(firstSnapshotRoot, "retired.json"), "utf8"),
    ) as { retiredAt: number };
    expect(retirement.retiredAt).toBeGreaterThanOrEqual(beforeRetirement);
    expect(retirement.retiredAt).toBeLessThanOrEqual(afterRetirement);
    expect(existsSync(join(nextSnapshotRoot, "retired.json"))).toBe(false);
  });

  it("retains the active, five newest retired, and recently retired generations", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-retired-pruning-");
    const snapshotsRoot = join(appRoot, ".eve", "dev-runtime", "snapshots");
    const activeSnapshotRoot = join(snapshotsRoot, "active");
    const withinGraceSnapshotRoot = join(snapshotsRoot, "within-grace");
    const expiredSnapshotRoots = Array.from({ length: 6 }, (_, index) =>
      join(snapshotsRoot, `expired-${String(index)}`),
    );
    const now = 10_000_000;
    const gracePeriodMs = 30 * 60 * 1_000;

    for (const snapshotRoot of [
      activeSnapshotRoot,
      withinGraceSnapshotRoot,
      ...expiredSnapshotRoots,
    ]) {
      await mkdir(snapshotRoot, { recursive: true });
      await writeFile(join(snapshotRoot, "activated"), "");
    }
    await writeFile(
      join(withinGraceSnapshotRoot, "retired.json"),
      `${JSON.stringify({ retiredAt: now - gracePeriodMs + 1 })}\n`,
    );
    for (const [index, snapshotRoot] of expiredSnapshotRoots.entries()) {
      await writeFile(
        join(snapshotRoot, "retired.json"),
        `${JSON.stringify({ retiredAt: now - gracePeriodMs - index - 1 })}\n`,
      );
    }
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized({
        runtimeAppRoot: join(activeSnapshotRoot, "source"),
        snapshotRoot: activeSnapshotRoot,
        snapshotSourceRoot: join(activeSnapshotRoot, "source"),
        sourceRoot: appRoot,
      }),
    });

    await pruneDevelopmentRuntimeArtifactsSnapshots({
      appRoot,
      now,
    });

    expect(existsSync(activeSnapshotRoot)).toBe(true);
    expect(existsSync(withinGraceSnapshotRoot)).toBe(true);
    for (const snapshotRoot of expiredSnapshotRoots.slice(0, 4)) {
      expect(existsSync(snapshotRoot)).toBe(true);
    }
    for (const snapshotRoot of expiredSnapshotRoots.slice(4)) {
      expect(existsSync(snapshotRoot)).toBe(false);
    }
  });

  it("starts a full grace period for an activated generation from an older format", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-legacy-retirement-");
    const snapshotsRoot = join(appRoot, ".eve", "dev-runtime", "snapshots");
    const activeSnapshotRoot = join(snapshotsRoot, "active");
    const legacySnapshotRoot = join(snapshotsRoot, "legacy");
    const now = 1_000_000;

    for (const snapshotRoot of [activeSnapshotRoot, legacySnapshotRoot]) {
      await mkdir(snapshotRoot, { recursive: true });
      await writeFile(join(snapshotRoot, "activated"), "");
    }
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized({
        runtimeAppRoot: join(activeSnapshotRoot, "source", "app"),
        snapshotRoot: activeSnapshotRoot,
        snapshotSourceRoot: join(activeSnapshotRoot, "source"),
        sourceRoot: appRoot,
      }),
    });
    await pruneDevelopmentRuntimeArtifactsSnapshots({
      appRoot,
      gracePeriodMs: 100,
      now,
      retainCount: 0,
    });

    expect(existsSync(legacySnapshotRoot)).toBe(true);
    await expect(readFile(join(legacySnapshotRoot, "retired.json"), "utf8")).resolves.toBe(
      `${JSON.stringify({ retiredAt: now })}\n`,
    );

    await pruneDevelopmentRuntimeArtifactsSnapshots({
      appRoot,
      gracePeriodMs: 100,
      now: now + 101,
      retainCount: 0,
    });
    expect(existsSync(activeSnapshotRoot)).toBe(true);
    expect(existsSync(legacySnapshotRoot)).toBe(false);
  });

  it("applies retirement policy without inspecting local Workflow storage", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-world-independent-pruning-");
    const snapshotsRoot = join(appRoot, ".eve", "dev-runtime", "snapshots");
    const activeSnapshotRoot = join(snapshotsRoot, "active");
    const retiredSnapshotRoot = join(snapshotsRoot, "retired");

    for (const snapshotRoot of [activeSnapshotRoot, retiredSnapshotRoot]) {
      await mkdir(snapshotRoot, { recursive: true });
      await writeFile(join(snapshotRoot, "activated"), "");
    }
    await writeFile(
      join(retiredSnapshotRoot, "retired.json"),
      `${JSON.stringify({ retiredAt: 1 })}\n`,
    );
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized({
        runtimeAppRoot: join(activeSnapshotRoot, "source"),
        snapshotRoot: activeSnapshotRoot,
        snapshotSourceRoot: join(activeSnapshotRoot, "source"),
        sourceRoot: appRoot,
      }),
    });
    const world = createWorld({ dataDir: resolveLocalWorkflowWorldDataDirectory(appRoot) });
    await world.events.create(null, {
      eventType: "run_created",
      eventData: { deploymentId: "retired", input: [], workflowName: "turn" },
    });
    await world.close?.();

    await pruneDevelopmentRuntimeArtifactsSnapshots({
      appRoot,
      gracePeriodMs: 0,
      now: 2,
      retainCount: 0,
    });

    expect(existsSync(activeSnapshotRoot)).toBe(true);
    expect(existsSync(retiredSnapshotRoot)).toBe(false);
  });

  it("removes a partially staged snapshot when staging fails", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-artifacts-failed-stage-");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(
      manifestPath,
      `${JSON.stringify({ agentRoot: "/outside-app", appRoot }, null, 2)}\n`,
    );

    await expect(
      stageDevelopmentRuntimeArtifactsSnapshot({
        paths: { compileDirectoryPath },
        project: { appRoot },
      } as CompileAgentResult),
    ).rejects.toThrow("outside runtime snapshot source root");

    await expect(readdir(join(appRoot, ".eve", "dev-runtime", "snapshots"))).resolves.toEqual([]);
  });

  it("rewrites runtime manifest roots without retaining authored source", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-artifacts-");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const toolPath = join(agentRoot, "tools", "get_weather.ts");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(join(agentRoot, "tools"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(toolPath, "export const temperature = 72;\n");
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          agentRoot,
          appRoot,
          subagents: [
            {
              agent: {
                agentRoot: join(agentRoot, "subagents", "forecast"),
                appRoot,
              },
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);
    await expect(activateSnapshot({ appRoot, snapshot })).rejects.toThrow(
      "before its authored modules are materialized",
    );
    await activateSnapshot({
      appRoot,
      snapshot: await markSnapshotMaterialized(snapshot),
    });

    await writeFile(toolPath, "export const temperature = 73;\n");

    expect(
      readDevelopmentRuntimeArtifactsSnapshotRoot(
        resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
      ),
    ).toBe(snapshot.runtimeAppRoot);
    await expect(
      readFile(resolveDevelopmentRuntimeArtifactsPointerPath(appRoot), "utf8").then(
        (source) => JSON.parse(source) as Record<string, unknown>,
      ),
    ).resolves.toMatchObject({
      appRoot,
      kind: "eve-dev-runtime-artifacts-pointer",
      runtimeAppRoot: snapshot.runtimeAppRoot,
      snapshotRoot: snapshot.snapshotRoot,
      version: 2,
    });
    expect(
      resolveNitroCompiledArtifactsSource({
        appRoot,
        devRuntimeArtifactsPointerPath: resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
        kind: "development",
        moduleMapLoaderPath: "/package/src/internal/authored-module-map-loader.ts",
      }),
    ).toMatchObject({
      appRoot: snapshot.runtimeAppRoot,
      kind: "disk",
    });
    expect(existsSync(join(snapshot.runtimeAppRoot, "agent", "tools", "get_weather.ts"))).toBe(
      false,
    );
    await expect(
      readFile(
        join(snapshot.runtimeAppRoot, ".eve", "compile", "compiled-agent-manifest.json"),
        "utf8",
      ),
    ).resolves.toContain(JSON.stringify(join(snapshot.runtimeAppRoot, "agent")));
  });

  it("hydrates Next-style agent imports from dev runtime snapshots", async () => {
    const { appRoot } = await createNextStyleImportSnapshotFixture();

    await withRuntimeSession(createRuntimeSession("next-imports-regression"), async () => {
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: resolveNitroCompiledArtifactsSource(
          createDevelopmentNitroArtifactsConfig({ appRoot }),
        ),
      });
      const routedToolModule =
        bundle.moduleMap.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modules["tools/routed.ts"];

      expect(routedToolModule).toMatchObject({
        routed: "router:session-auth",
      });
    });
  });

  it("hydrates Next-style agent imports when dev snapshot artifacts are loaded from disk", async () => {
    const { appRoot } = await createNextStyleImportSnapshotFixture();
    const runtimeAppRoot = readDevelopmentRuntimeArtifactsSnapshotRoot(
      resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
    );

    expect(runtimeAppRoot).toBeDefined();

    await withRuntimeSession(createRuntimeSession("next-imports-direct-disk-repro"), async () => {
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(runtimeAppRoot!),
      });
      const routedToolModule =
        bundle.moduleMap.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modules["tools/routed.ts"];

      expect(routedToolModule).toMatchObject({
        routed: "router:session-auth",
      });
    });
  });

  it("uses workspace tsconfig topology without retaining it in runtime snapshots", async () => {
    const workspaceRoot = await createScratchDirectory("eve-dev-runtime-workspace-");
    const appRoot = join(workspaceRoot, "agents", "d0");
    const agentRoot = join(appRoot, "agent");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(join(workspaceRoot, "agents", "unused"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(workspaceRoot, "pnpm-workspace.yaml"), "packages:\n  - agents/*\n");
    await writeFile(join(workspaceRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(
      join(workspaceRoot, "tsconfig.base.json"),
      '{ "compilerOptions": { "module": "NodeNext", "moduleResolution": "NodeNext" } }\n',
    );
    await writeFile(join(workspaceRoot, "agents", "unused", "package.json"), '{"name":"unused"}\n');
    await writeFile(join(appRoot, "package.json"), '{"name":"d0-agent","type":"module"}\n');
    await writeFile(
      join(appRoot, "tsconfig.json"),
      '{ "extends": "../../tsconfig.base.json", "compilerOptions": { "target": "ES2024" } }\n',
    );
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(manifestPath, `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    expect(snapshot.runtimeAppRoot).toBe(join(snapshot.snapshotSourceRoot, "agents", "d0"));
    expect(existsSync(join(snapshot.snapshotSourceRoot, "tsconfig.base.json"))).toBe(false);
    expect(existsSync(join(snapshot.runtimeAppRoot, "tsconfig.json"))).toBe(false);
    expect(existsSync(join(snapshot.snapshotSourceRoot, "agents", "unused"))).toBe(false);
  });

  it("mounts local workspace packages resolved through app node_modules symlinks in place", async () => {
    const workspaceRoot = await createScratchDirectory("eve-dev-runtime-linked-package-");
    const appRoot = join(workspaceRoot, "apps", "agent-app");
    const agentRoot = join(appRoot, "agent");
    const packageRoot = join(workspaceRoot, "packages", "message");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(join(packageRoot, "dist"), { recursive: true });
    await mkdir(join(workspaceRoot, "packages", "unused"), { recursive: true });
    await mkdir(join(appRoot, "node_modules", "@repo"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(
      join(workspaceRoot, "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n  - packages/*\n",
    );
    await writeFile(join(workspaceRoot, "package.json"), '{"type":"module"}\n');
    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify(
        {
          dependencies: {
            "@repo/message": "workspace:*",
          },
          name: "agent-app",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(appRoot, "tsconfig.json"),
      '{ "compilerOptions": { "target": "ES2024" } }\n',
    );
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify(
        {
          exports: "./dist/index.js",
          name: "@repo/message",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(packageRoot, "dist", "index.js"),
      'export const message = "snapshotted";\n',
    );
    await writeFile(
      join(workspaceRoot, "packages", "unused", "package.json"),
      '{"name":"unused"}\n',
    );
    await symlink(packageRoot, join(appRoot, "node_modules", "@repo", "message"), "junction");
    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { message } from "@repo/message";\nexport const result = message;\n',
    );
    await writeFile(manifestPath, `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    await writeFile(join(packageRoot, "dist", "index.js"), 'export const message = "live";\n');

    expect(existsSync(join(snapshot.snapshotSourceRoot, "packages"))).toBe(false);
    const snapshotMountPath = join(snapshot.runtimeAppRoot, "node_modules", "@repo", "message");
    await expect(lstat(snapshotMountPath).then((stats) => stats.isSymbolicLink())).resolves.toBe(
      true,
    );
    await expect(realpath(snapshotMountPath)).resolves.toBe(await realpath(packageRoot));

    expect(existsSync(join(snapshot.runtimeAppRoot, "agent"))).toBe(false);
  });

  it("mounts workspace extension packages without retaining their source trees", async () => {
    const workspaceRoot = await createScratchDirectory("eve-dev-runtime-extension-package-");
    const appRoot = join(workspaceRoot, "apps", "agent-app");
    const agentRoot = join(appRoot, "agent");
    const packageRoot = join(workspaceRoot, "packages", "acme-extension");
    const extensionRoot = join(packageRoot, "extension");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(join(extensionRoot, "tools"), { recursive: true });
    await mkdir(join(appRoot, "node_modules", "@acme"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(
      join(workspaceRoot, "pnpm-workspace.yaml"),
      "packages:\n  - apps/*\n  - packages/*\n",
    );
    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify(
        {
          dependencies: {
            "@acme/extension": "workspace:*",
          },
          name: "agent-app",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify(
        {
          exports: "./extension/extension.mjs",
          name: "@acme/extension",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(join(extensionRoot, "extension.mjs"), "export default {};\n");
    await writeFile(
      join(extensionRoot, "tools", "read_label.mjs"),
      'export default { execute: () => "original" };\n',
    );
    await symlink(packageRoot, join(appRoot, "node_modules", "@acme", "extension"), "junction");
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(manifestPath, `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      manifest: {
        agentRoot,
        appRoot,
        extensionMounts: [{ sourceRoot: extensionRoot }],
      },
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    await writeFile(
      join(extensionRoot, "tools", "read_label.mjs"),
      'export default { execute: () => "live" };\n',
    );

    expect(existsSync(join(snapshot.snapshotSourceRoot, "packages", "acme-extension"))).toBe(false);
    const snapshotMountPath = join(snapshot.runtimeAppRoot, "node_modules", "@acme", "extension");
    await expect(realpath(snapshotMountPath)).resolves.toBe(await realpath(packageRoot));
  });

  it("rewrites hoisted extension subagent roots into source snapshots", async () => {
    const workspaceRoot = await createScratchDirectory(
      "eve-dev-runtime-hoisted-extension-subagent-",
    );
    const appRoot = join(workspaceRoot, "agents", "support");
    const agentRoot = join(appRoot, "agent");
    const packageRoot = join(workspaceRoot, "node_modules", "@acme", "crm");
    const extensionRoot = join(packageRoot, "dist", "extension");
    const reviewerRoot = join(extensionRoot, "subagents", "reviewer");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(reviewerRoot, { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(workspaceRoot, "pnpm-workspace.yaml"), "packages:\n  - agents/*\n");
    await writeFile(
      join(workspaceRoot, "package.json"),
      JSON.stringify({
        dependencies: { "@acme/crm": "1.0.0" },
        private: true,
      }),
    );
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "@acme/crm", version: "1.0.0" }),
    );
    await writeFile(join(reviewerRoot, "agent.ts"), "export const review = true;\n");
    const compiledManifest = {
      agentRoot,
      appRoot,
      extensionMounts: [{ sourceRoot: extensionRoot }],
      subagents: [
        {
          agent: {
            agentRoot: reviewerRoot,
            appRoot: packageRoot,
            extensionMounts: [{ sourceRoot: extensionRoot }],
          },
          owner: {
            kind: "extension",
            namespace: "crm",
            packageName: "@acme/crm",
          },
        },
      ],
    };
    await writeFile(manifestPath, `${JSON.stringify(compiledManifest, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      manifest: compiledManifest,
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);
    const rewrittenManifest = JSON.parse(
      await readFile(
        join(snapshot.runtimeAppRoot, ".eve", "compile", "compiled-agent-manifest.json"),
        "utf8",
      ),
    ) as {
      subagents: Array<{ agent: { agentRoot: string; appRoot: string } }>;
    };

    expect(rewrittenManifest.subagents[0]?.agent).toMatchObject({
      agentRoot: join(
        snapshot.runtimeAppRoot,
        "node_modules",
        "@acme",
        "crm",
        "dist",
        "extension",
        "subagents",
        "reviewer",
      ),
      appRoot: join(snapshot.runtimeAppRoot, "node_modules", "@acme", "crm"),
    });
    expect(
      existsSync(
        join(
          snapshot.snapshotSourceRoot,
          "node_modules",
          "@acme",
          "crm",
          "dist",
          "extension",
          "subagents",
          "reviewer",
        ),
      ),
    ).toBe(true);
  });

  it("mounts workspace packages nested inside the app root without copying them", async () => {
    const appRoot = await createScratchDirectory("eve-dev-runtime-nested-workspace-");
    const agentRoot = join(appRoot, "agent");
    const packageRoot = join(appRoot, "packages", "nested");
    const installedPackageRoot = join(packageRoot, "node_modules", "external-value");
    const compileDirectoryPath = join(appRoot, ".eve", "compile");
    const manifestPath = join(compileDirectoryPath, "compiled-agent-manifest.json");

    await mkdir(agentRoot, { recursive: true });
    await mkdir(join(packageRoot, "dist"), { recursive: true });
    await mkdir(installedPackageRoot, { recursive: true });
    await mkdir(join(appRoot, "node_modules", "@repo"), { recursive: true });
    await mkdir(compileDirectoryPath, { recursive: true });
    await writeFile(join(appRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify(
        {
          dependencies: {
            "@repo/nested": "workspace:*",
          },
          name: "agent-app",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify(
        {
          dependencies: {
            "external-value": "1.0.0",
          },
          exports: "./dist/index.js",
          name: "@repo/nested",
          type: "module",
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(installedPackageRoot, "package.json"),
      '{"name":"external-value","version":"1.0.0","type":"module","exports":"./index.js"}\n',
    );
    await writeFile(join(installedPackageRoot, "index.js"), 'export const value = "nested";\n');
    await writeFile(
      join(packageRoot, "dist", "index.js"),
      'import { value } from "external-value";\nexport const message = value;\n',
    );
    await symlink(packageRoot, join(appRoot, "node_modules", "@repo", "nested"), "junction");
    await writeFile(join(agentRoot, "agent.ts"), "export const answer = 42;\n");
    await writeFile(manifestPath, `${JSON.stringify({ agentRoot, appRoot }, null, 2)}\n`);

    const snapshot = await stageDevelopmentRuntimeArtifactsSnapshot({
      paths: { compileDirectoryPath },
      project: { appRoot },
    } as CompileAgentResult);

    expect(
      existsSync(join(snapshot.snapshotSourceRoot, "packages", "nested", "dist", "index.js")),
    ).toBe(false);
    const snapshotMountPath = join(snapshot.runtimeAppRoot, "node_modules", "@repo", "nested");
    await expect(realpath(snapshotMountPath)).resolves.toBe(await realpath(packageRoot));
  });

  it("stages extensions with uninstalled optional peer externals and mounts them when installed in the host", async () => {
    const workspaceRoot = await createScratchDirectory("eve-dev-runtime-optional-ext-");
    const appRoot = join(workspaceRoot, "app");
    const agentRoot = join(appRoot, "agent");
    const extPackageRoot = join(workspaceRoot, "packages", "adapter");
    const extDistRoot = join(extPackageRoot, "dist", "extension");
    const requiredPkgRoot = join(extPackageRoot, "node_modules", "required-ext");

    await mkdir(join(agentRoot, "extensions"), { recursive: true });
    await mkdir(extDistRoot, { recursive: true });
    await mkdir(requiredPkgRoot, { recursive: true });
    await mkdir(join(appRoot, "node_modules", "@acme"), { recursive: true });

    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify({
        name: "optional-ext-app",
        type: "module",
        dependencies: { "@acme/adapter": "workspace:*" },
      }),
    );
    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n',
    );
    await writeFile(join(agentRoot, "instructions.md"), "Test agent.\n");
    await writeFile(
      join(agentRoot, "extensions", "adapter.ts"),
      'export { default } from "@acme/adapter";\n',
    );
    await writeFile(
      join(extPackageRoot, "package.json"),
      JSON.stringify({
        name: "@acme/adapter",
        type: "module",
        exports: { ".": "./dist/extension/extension.mjs" },
        dependencies: { "required-ext": "1.0.0" },
        peerDependencies: { "optional-driver": "^1.0.0", "optional-subpath": "^1.0.0" },
        peerDependenciesMeta: {
          "optional-driver": { optional: true },
          "optional-subpath": { optional: true },
        },
        eve: { extension: { dist: "dist/extension" } },
      }),
    );
    await writeFile(
      join(extDistRoot, "_manifest.json"),
      JSON.stringify({
        kind: EXTENSION_COMPATIBILITY_MANIFEST_KIND,
        formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
        builtWithEve: resolveInstalledPackageInfo().version,
        contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
        build: { externalDependencies: ["optional-driver", "optional-subpath", "required-ext"] },
      }),
    );
    await writeFile(
      join(extDistRoot, "extension.mjs"),
      'import { defineExtension } from "eve/extension";\nexport default defineExtension();\n',
    );
    await writeFile(
      join(requiredPkgRoot, "package.json"),
      JSON.stringify({ name: "required-ext", version: "1.0.0", type: "module", main: "index.js" }),
    );
    await writeFile(join(requiredPkgRoot, "index.js"), "export const required = true;\n");
    await symlink(extPackageRoot, join(appRoot, "node_modules", "@acme", "adapter"), "junction");

    const withoutOptional = await compileAgent({ startPath: appRoot });
    const snapshotWithoutOptional = await stageDevelopmentRuntimeArtifactsSnapshot(withoutOptional);
    expect(withoutOptional.manifest.extensionMounts[0]?.externalDependencies).toEqual([
      "required-ext",
    ]);
    expect(withoutOptional.manifest.config.build?.externalDependencies).toEqual(["required-ext"]);
    await expect(
      realpath(join(snapshotWithoutOptional.runtimeAppRoot, "node_modules", "required-ext")),
    ).resolves.toBe(await realpath(requiredPkgRoot));
    expect(
      existsSync(join(snapshotWithoutOptional.runtimeAppRoot, "node_modules", "optional-driver")),
    ).toBe(false);

    const optionalPkgRoot = join(appRoot, "node_modules", "optional-driver");
    await mkdir(optionalPkgRoot, { recursive: true });
    await writeFile(
      join(optionalPkgRoot, "package.json"),
      JSON.stringify({
        name: "optional-driver",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
    );
    await writeFile(join(optionalPkgRoot, "index.js"), "export const optional = true;\n");

    const optionalSubpathRoot = join(appRoot, "node_modules", "optional-subpath");
    await mkdir(optionalSubpathRoot, { recursive: true });
    await writeFile(
      join(optionalSubpathRoot, "package.json"),
      JSON.stringify({
        name: "optional-subpath",
        version: "1.0.0",
        type: "module",
        exports: { "./client": "./client.js" },
      }),
    );
    await writeFile(join(optionalSubpathRoot, "client.js"), "export const subpath = true;\n");

    const withOptional = await compileAgent({ startPath: appRoot });
    expect(withOptional.manifest.extensionMounts[0]?.externalDependencies).toEqual([
      "optional-driver",
      "optional-subpath",
      "required-ext",
    ]);
    expect(withOptional.manifest.config.build?.externalDependencies).toEqual([
      "optional-driver",
      "optional-subpath",
      "required-ext",
    ]);

    const snapshotWithOptional = await stageDevelopmentRuntimeArtifactsSnapshot(withOptional);
    await expect(
      realpath(join(snapshotWithOptional.runtimeAppRoot, "node_modules", "optional-driver")),
    ).resolves.toBe(await realpath(optionalPkgRoot));
    await expect(
      realpath(join(snapshotWithOptional.runtimeAppRoot, "node_modules", "optional-subpath")),
    ).resolves.toBe(await realpath(optionalSubpathRoot));

    await rm(requiredPkgRoot, { recursive: true, force: true });
    await expect(stageDevelopmentRuntimeArtifactsSnapshot(withOptional)).rejects.toThrow(
      'Cannot resolve extension external dependency "required-ext" from its mounted extension package.',
    );
  });
});
