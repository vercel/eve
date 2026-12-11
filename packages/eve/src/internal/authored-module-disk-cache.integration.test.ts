import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createAuthoredModuleGraph } from "#internal/authored-module-graph.js";
import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import * as rolldownModule from "#internal/bundler/rolldown.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

describe("authored-module disk cache", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("reuses cached graph bundles across graph instances and invalidates on content change", async () => {
    const app = await createAppRoot("eve-disk-cache-graph-", {
      files: {
        "agent/helper.ts": "export const value = 1;\n",
        "agent/entry.ts": 'import { value } from "./helper";\nexport default value + 10;\n',
      },
    });
    const entryFile = join(app.appRoot, "agent", "entry.ts");
    const helperFile = join(app.appRoot, "agent", "helper.ts");
    const buildSpy = vi.spyOn(rolldownModule, "buildWithRolldown");

    const firstGraph = createAuthoredModuleGraph([entryFile], { appRoot: app.appRoot });
    const firstPath = await firstGraph.entryPath(entryFile, []);
    expect(firstPath).toBeDefined();
    expect(buildSpy).toHaveBeenCalledTimes(1);

    const secondGraph = createAuthoredModuleGraph([entryFile], { appRoot: app.appRoot });
    const secondPath = await secondGraph.entryPath(entryFile, []);
    expect(secondPath).toBe(firstPath);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    await writeFile(helperFile, "export const value = 2;\n", "utf8");
    const thirdGraph = createAuthoredModuleGraph([entryFile], { appRoot: app.appRoot });
    const thirdPath = await thirdGraph.entryPath(entryFile, []);
    expect(thirdPath).toBeDefined();
    expect(thirdPath).not.toBe(firstPath);
    expect(buildSpy).toHaveBeenCalledTimes(2);
    const ns = await loadAuthoredModuleNamespace(entryFile, {
      appRoot: app.appRoot,
      graph: thirdGraph,
    });
    expect(ns.default).toBe(12);

    await rm(thirdPath!, { force: true });
    const fourthGraph = createAuthoredModuleGraph([entryFile], { appRoot: app.appRoot });
    const fourthPath = await fourthGraph.entryPath(entryFile, []);
    expect(fourthPath).toBe(thirdPath);
    expect(buildSpy).toHaveBeenCalledTimes(3);
  });

  it("reuses cached single-module bundles and invalidates when imported files change", async () => {
    const app = await createAppRoot("eve-disk-cache-single-", {
      files: {
        "agent/lib.ts": 'export const label = "alpha";\n',
        "agent/mod.ts": 'import { label } from "./lib";\nexport default label;\n',
      },
    });
    const modFile = join(app.appRoot, "agent", "mod.ts");
    const libFile = join(app.appRoot, "agent", "lib.ts");
    const buildSpy = vi.spyOn(rolldownModule, "buildSingleRolldownChunk");

    const first = await loadAuthoredModuleNamespace(modFile, { appRoot: app.appRoot });
    expect(first.default).toBe("alpha");
    expect(buildSpy).toHaveBeenCalledTimes(1);

    const second = await loadAuthoredModuleNamespace(modFile, { appRoot: app.appRoot });
    expect(second.default).toBe("alpha");
    expect(buildSpy).toHaveBeenCalledTimes(1);

    await writeFile(libFile, 'export const label = "beta";\n', "utf8");
    const third = await loadAuthoredModuleNamespace(modFile, { appRoot: app.appRoot });
    expect(third.default).toBe("beta");
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });
});
