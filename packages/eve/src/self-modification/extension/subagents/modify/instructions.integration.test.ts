import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { dynamicEvaluate } from "#dynamic/definition.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { installLocalDevCapabilityEnvironment } from "#services/dev-client/local-dev-capability.js";

import instructions from "./instructions.js";
import traceAnalysisSkill from "./skills/trace_analysis.js";

const serverUrl = "http://127.0.0.1:3000";
const createTemporaryDirectory = useTemporaryDirectories();

afterEach(() => {
  vi.unstubAllEnvs();
});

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

describe("self-modification local instructions and trace_analysis docs path", () => {
  it("returns null outside eve dev", () => {
    vi.stubEnv("EVE_DEV", undefined);

    expect(dynamicEvaluate(instructions)({} as never)).toBeNull();
    expect(dynamicEvaluate(traceAnalysisSkill)({} as never)).toBeNull();
  });

  describe.skipIf(process.platform === "win32")("on POSIX hosts", () => {
    it.each([
      {
        expectedDocsPath: "../../node_modules/eve/docs",
        memberSubpath: "agents/support",
        name: "resolves ancestor eve docs relative to an agent-workspace member root",
        packageLayout: "with-docs",
      },
      {
        expectedDocsPath: "node_modules/eve/docs",
        memberSubpath: undefined,
        name: "uses node_modules/eve/docs directly for a single-agent project",
        packageLayout: "with-docs",
      },
      {
        expectedDocsPath: "node_modules/eve/docs",
        memberSubpath: "agents/support",
        name: "falls back to node_modules/eve/docs when ancestor eve lacks a docs directory",
        packageLayout: "without-docs",
      },
      {
        expectedDocsPath: "node_modules/eve/docs",
        memberSubpath: undefined,
        name: "falls back to node_modules/eve/docs when eve cannot be resolved from appRoot",
        packageLayout: "missing-package",
      },
    ] as const)("$name", async ({ expectedDocsPath, memberSubpath, packageLayout }) => {
      const root = await createTemporaryDirectory("eve-self-mod-docs-");
      await writeFile(join(root, "package.json"), '{"name":"fixture"}\n');
      if (packageLayout !== "missing-package") {
        await installFakeEvePackage(root, { withDocs: packageLayout === "with-docs" });
      }
      const appRoot = memberSubpath === undefined ? root : join(root, memberSubpath);
      await mkdir(join(appRoot, "agent"), { recursive: true });

      vi.stubEnv("EVE_DEV", "1");
      const restore = installLocalDevCapabilityEnvironment({ appRoot, serverUrl });
      try {
        const resolvedInstructions = await dynamicEvaluate(instructions)({} as never);
        const resolvedSkill = await dynamicEvaluate(traceAnalysisSkill)({} as never);

        expect(resolvedInstructions?.content).toContain(
          `The eve framework documentation is available at ${expectedDocsPath}.`,
        );
        expect(resolvedSkill?.content).toContain(`Inspect \`agent/\` or \`${expectedDocsPath}\``);
      } finally {
        restore();
      }
    });
  });
});
