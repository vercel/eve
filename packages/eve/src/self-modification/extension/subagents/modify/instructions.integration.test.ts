import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { dynamicEvaluate } from "#dynamic/definition.js";
import { installLocalDevCapabilityEnvironment } from "#runtime/local-dev-capability.js";

import instructions from "./instructions.js";
import traceAnalysisSkill from "./skills/trace_analysis.js";

const serverUrl = "http://127.0.0.1:3000";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function createTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function installFakeEvePackage(root: string, options: { readonly withDocs?: boolean } = {}) {
  await mkdir(join(root, "node_modules/eve"), { recursive: true });
  await writeFile(
    join(root, "node_modules/eve/package.json"),
    '{"name":"eve","version":"1.0.0"}\n',
  );
  if (options.withDocs !== false) {
    await mkdir(join(root, "node_modules/eve/docs"), { recursive: true });
    await writeFile(join(root, "node_modules/eve/docs/README.md"), "eve docs\n");
  }
}

async function withDevAppRoot<T>(appRoot: string, callback: () => Promise<T>): Promise<T> {
  vi.stubEnv("EVE_DEV", "1");
  const restore = installLocalDevCapabilityEnvironment({ appRoot, serverUrl });
  try {
    return await callback();
  } finally {
    restore();
  }
}

describe("self-modification local instructions and trace_analysis docs path", () => {
  it("resolves ancestor eve docs relative to an agent-workspace member root", async () => {
    const workspaceRoot = await createTempDir("eve-self-mod-workspace-");
    await writeFile(join(workspaceRoot, "package.json"), '{"name":"workspace"}\n');
    await installFakeEvePackage(workspaceRoot);
    const memberRoot = join(workspaceRoot, "agents/support");
    await mkdir(join(memberRoot, "agent"), { recursive: true });

    await withDevAppRoot(memberRoot, async () => {
      const resolvedInstructions = await dynamicEvaluate(instructions)({} as never);
      const resolvedSkill = await dynamicEvaluate(traceAnalysisSkill)({} as never);

      expect(resolvedInstructions?.content).toContain(
        "The eve framework documentation is available at ../../node_modules/eve/docs.",
      );
      expect(resolvedSkill?.content).toContain("Inspect `agent/` or `../../node_modules/eve/docs`");
    });
  });

  it("uses node_modules/eve/docs directly for a single-agent project", async () => {
    const appRoot = await createTempDir("eve-self-mod-standalone-");
    await writeFile(join(appRoot, "package.json"), '{"name":"standalone"}\n');
    await installFakeEvePackage(appRoot);
    await mkdir(join(appRoot, "agent"), { recursive: true });

    await withDevAppRoot(appRoot, async () => {
      const resolvedInstructions = await dynamicEvaluate(instructions)({} as never);
      const resolvedSkill = await dynamicEvaluate(traceAnalysisSkill)({} as never);

      expect(resolvedInstructions?.content).toContain(
        "The eve framework documentation is available at node_modules/eve/docs.",
      );
      expect(resolvedSkill?.content).toContain("Inspect `agent/` or `node_modules/eve/docs`");
    });
  });

  it("falls back to node_modules/eve/docs when eve docs cannot be resolved from appRoot", async () => {
    const appRoot = await createTempDir("eve-self-mod-no-docs-");
    await installFakeEvePackage(appRoot, { withDocs: false });

    await withDevAppRoot(appRoot, async () => {
      const resolvedInstructions = await dynamicEvaluate(instructions)({} as never);
      const resolvedSkill = await dynamicEvaluate(traceAnalysisSkill)({} as never);

      expect(resolvedInstructions?.content).toContain(
        "The eve framework documentation is available at node_modules/eve/docs.",
      );
      expect(resolvedSkill?.content).toContain("Inspect `agent/` or `node_modules/eve/docs`");
    });
  });

  it("returns null outside eve dev", async () => {
    vi.stubEnv("EVE_DEV", undefined);

    await expect(Promise.resolve(dynamicEvaluate(instructions)({} as never))).resolves.toBeNull();
    await expect(
      Promise.resolve(dynamicEvaluate(traceAnalysisSkill)({} as never)),
    ).resolves.toBeNull();
  });
});
