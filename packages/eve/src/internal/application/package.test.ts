import { describe, expect, it } from "vitest";

import { version as workflowCoreVersion } from "#compiled/@workflow/core/version.js";
import { resolveWorkflowModulePath } from "#internal/application/package.js";

describe("resolveWorkflowModulePath", () => {
  it("resolves historical workflow specifiers to narrowed runtime modules", () => {
    expect(resolveWorkflowModulePath("workflow")).toMatch(/\/src\/internal\/workflow\/index\.ts$/);
    expect(resolveWorkflowModulePath("workflow/api")).toMatch(
      /\/src\/internal\/workflow\/runtime\.ts$/,
    );
    expect(resolveWorkflowModulePath("workflow/internal/builtins")).toMatch(
      /\/src\/internal\/workflow\/builtins\.ts$/,
    );
    expect(resolveWorkflowModulePath("workflow/internal/private")).toMatch(
      /\/\.generated\/compiled\/@workflow\/core\/private\.js$/,
    );
    expect(resolveWorkflowModulePath("workflow/runtime")).toMatch(
      /\/src\/internal\/workflow\/runtime\.ts$/,
    );
  });
});

describe("vendored Workflow version", () => {
  it("returns a semantic version for the vendored Core runtime", () => {
    expect(workflowCoreVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});
