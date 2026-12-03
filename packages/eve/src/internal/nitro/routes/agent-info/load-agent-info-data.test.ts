import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readBundledCompiledArtifacts: vi.fn(() => null),
}));

vi.mock("#runtime/loaders/bundled-artifacts.js", async () => {
  const actual = await vi.importActual<typeof import("#runtime/loaders/bundled-artifacts.js")>(
    "#runtime/loaders/bundled-artifacts.js",
  );
  return {
    ...actual,
    readBundledCompiledArtifacts: mocks.readBundledCompiledArtifacts,
  };
});

describe("resolveAgentInfoCompiledArtifactsSource", () => {
  it("resolves disk artifacts for development configs without an in-process agent", async () => {
    const { resolveAgentInfoCompiledArtifactsSource } =
      await import("#internal/nitro/routes/agent-info/load-agent-info-data.js");

    expect(
      resolveAgentInfoCompiledArtifactsSource({
        appRoot: "/tmp/app",
        kind: "development",
        moduleMapLoaderPath: "/tmp/eve/src/internal/authored-module-map-loader.ts",
      }),
    ).toEqual({
      appRoot: "/tmp/app",
      kind: "disk",
      moduleMapLoaderPath: "/tmp/eve/src/internal/authored-module-map-loader.ts",
      sandboxAppRoot: "/tmp/app",
    });
  });
});
