import { describe, expect, it } from "vitest";

import { COMPILE_METADATA_VERSION } from "#shared/compile-artifact.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import * as programmaticSourceLoader from "#public/internal/programmatic-source-loader.js";

describe("bundle format contract", () => {
  it("pins the format version with the compile metadata version it covers", () => {
    expect({ BUNDLE_FORMAT_VERSION, COMPILE_METADATA_VERSION }).toEqual({
      BUNDLE_FORMAT_VERSION: 2,
      COMPILE_METADATA_VERSION: 7,
    });
  });

  it("pins the exports that a compiled agent entry imports from the programmatic source loader", () => {
    expect(Object.keys(programmaticSourceLoader).sort()).toEqual([
      "assembleStaticAgentEntry",
      "createBundledAgentEntry",
      "interopAuthoredModuleNamespace",
      "loadFrameworkProgrammaticModule",
      "memoizeModuleNamespaceFactories",
      "resolveEntryChannelModules",
    ]);
  });
});
