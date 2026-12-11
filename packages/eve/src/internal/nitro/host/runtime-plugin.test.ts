import { describe, expect, it } from "vitest";

import { BUILD_DEPLOYMENT_ID_PLACEHOLDER } from "#internal/nitro/host/build-deployment-id.js";
import { createRuntimePluginSource } from "#internal/nitro/host/runtime-plugin.js";

describe("createRuntimePluginSource", () => {
  const artifacts = {
    bootstrapPath: "/tmp/compiled-artifacts-bootstrap.mjs",
    workflowWorldPluginPath: "/tmp/compiled-artifacts-workflow-world.mjs",
  };

  it("registers a lazy workflow world loader without emitting a duplicate build deployment id placeholder", () => {
    const source = createRuntimePluginSource(
      { lazyWorkflowWorld: true, workflowSandbox: false },
      artifacts,
    );

    expect(source).toContain("registerWorkflowWorldLoader(() => import(");
    expect(source).toContain("closeInstalledWorkflowWorld");
    expect(source).not.toContain("installWorkflowDeploymentId");
    expect(source).not.toContain(BUILD_DEPLOYMENT_ID_PLACEHOLDER);
  });

  it("imports the workflow world plugin eagerly when lazyWorkflowWorld is disabled", () => {
    const source = createRuntimePluginSource(
      { lazyWorkflowWorld: false, workflowSandbox: false },
      artifacts,
    );

    expect(source).toContain('import "/tmp/compiled-artifacts-workflow-world.mjs";');
    expect(source).toContain("closeWorkflowWorld");
    expect(source).not.toContain("registerWorkflowWorldLoader");
  });
});
