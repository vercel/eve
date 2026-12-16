import { describe, expect, it } from "vitest";

import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  createFrameworkModuleCandidates,
  loadFrameworkProgrammaticModule,
} from "#framework/sources/registry.js";

describe("framework programmatic registry", () => {
  const [candidate] = createFrameworkModuleCandidates({ isRoot: true, nodeId: "root" });
  const backing = candidate!.backing;
  if (backing.kind !== "programmatic") throw new Error("expected a programmatic backing");

  it("does not tie the artifact revision to the installed eve version, so a bundle loads across eve releases", () => {
    expect(backing.revision).not.toContain(resolveInstalledPackageInfo().version);
    expect(backing.revision).not.toMatch(/\d+\.\d+\.\d+/u);
  });

  it("loads a binding written by a build of another eve version that shares the revision", async () => {
    await expect(loadFrameworkProgrammaticModule({ ...backing })).resolves.toBeDefined();
  });

  it("rejects a binding from an incompatible registry contract", async () => {
    await expect(
      loadFrameworkProgrammaticModule({ ...backing, revision: "eve:compiled-manifest-v0" }),
    ).rejects.toThrow(/revision mismatch/u);
  });
});
