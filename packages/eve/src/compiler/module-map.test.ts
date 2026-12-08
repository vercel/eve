import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadAuthoredModuleNamespace: vi.fn(async () => ({ default: {} })),
}));

vi.mock("#internal/authored-module-loader.js", () => ({
  loadAuthoredModuleNamespace: mocks.loadAuthoredModuleNamespace,
}));

import { createCompiledBindingNamespaceLoader } from "#compiler/load-binding-namespace.js";
import {
  collectRuntimeModuleBindingsForManifest,
  createCompiledModuleMapSource,
} from "#compiler/module-map.js";
import { compileFromMemory } from "#internal/testing/compile-from-memory.js";

describe("compiled module maps", () => {
  it("renders every runtime binding and no compile-only or shadowed source", async () => {
    const { manifest } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: [{ name: "weather" }],
    });
    const source = createCompiledModuleMapSource({
      manifest,
      moduleMapPath: "/app/.eve/compile/module-map.mjs",
    });

    for (const [sourceId, binding] of Object.entries(manifest.bindings)) {
      if (binding.usage.runtimeEntry) expect(source).toContain(JSON.stringify(sourceId));
      else expect(source).not.toContain(JSON.stringify(sourceId));
    }
    for (const entry of manifest.sourceComposition.entries) {
      if (entry.kind === "shadowed") {
        expect(source).not.toContain(JSON.stringify(entry.source.sourceId));
      }
    }
    expect(source).toContain("loadFrameworkProgrammaticModule");
    expect(source).toContain("memoizeModuleNamespaceFactories");
  });

  it("collects exactly the runtime node bindings plus explicit remote bindings", async () => {
    const { manifest } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: [{ name: "weather" }, { name: "echo" }],
    });

    expect(
      collectRuntimeModuleBindingsForManifest(manifest).map((entry) => entry.sourceId),
    ).toEqual(
      Object.entries(manifest.bindings)
        .filter(([, binding]) => binding.usage.runtimeEntry)
        .map(([sourceId]) => sourceId)
        .sort(),
    );
  });

  it("uses the selected semantic revision in generated programmatic loads", async () => {
    const { manifest } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const sandboxBinding = manifest.bindings[manifest.sandbox.sourceId]!;
    const source = createCompiledModuleMapSource({
      manifest,
      moduleMapPath: "/app/.eve/compile/module-map.mjs",
    });

    expect(sandboxBinding.backing).toMatchObject({
      kind: "programmatic",
      semanticRevision: "eve:default-sandbox:v1",
    });
    expect(source).toContain("eve:default-sandbox:v1");
  });

  it("loads extension bindings with their logical mount identity", async () => {
    mocks.loadAuthoredModuleNamespace.mockClear();
    const loadNamespace = createCompiledBindingNamespaceLoader({
      appRoot: "/application",
      bindings: {
        extTool: {
          backing: {
            extensionScope: { namespace: "renamed-mount", sourceRoot: "/extension" },
            externalDependencies: [],
            kind: "filesystem",
            sourcePath: "/extension/tool.ts",
          },
          logicalPath: "tools/renamed-mount__tool.ts",
          owner: {
            kind: "extension",
            mountId: "extensions/renamed-mount",
            namespace: "renamed-mount",
            packageName: "@acme/crm",
          },
        },
        appTool: {
          backing: {
            externalDependencies: [],
            kind: "filesystem",
            sourcePath: "/application/tool.ts",
          },
          logicalPath: "tools/tool.ts",
          owner: { kind: "application" },
        },
      },
    });

    await loadNamespace("extTool");
    await loadNamespace("appTool");

    expect(mocks.loadAuthoredModuleNamespace).toHaveBeenCalledWith(
      "/extension/tool.ts",
      expect.objectContaining({
        extension: expect.objectContaining({ mountId: "extensions/renamed-mount" }),
        externalDependencies: [],
      }),
    );
    expect(mocks.loadAuthoredModuleNamespace).toHaveBeenCalledWith(
      "/application/tool.ts",
      expect.objectContaining({
        extension: undefined,
        externalDependencies: [],
      }),
    );
  });
});
