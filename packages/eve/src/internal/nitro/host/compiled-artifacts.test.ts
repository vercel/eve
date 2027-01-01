import { describe, expect, it } from "vitest";

import { createWorkflowWorldPluginSource } from "#internal/nitro/host/compiled-artifacts.js";
import { WORLD_POSTGRES_PACKAGE } from "#shared/postgres-chart.js";

describe("createWorkflowWorldPluginSource", () => {
  it("imports a configured world package and delegates its construction to Workflow", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/compiled-artifacts-bootstrap.mjs",
      configuredWorld: "@acme/eve-world",
      defaultWorld: "vercel",
    });

    expect(source).toContain('import "/app/.eve/compile/compiled-artifacts-bootstrap.mjs";');
    expect(source).toContain('import * as workflowWorldModule from "@acme/eve-world";');
    expect(source).toContain("import { installWorkflowWorld } from ");
    expect(source).toContain(
      "const workflowWorld = await createWorldFromModule(workflowWorldModule);",
    );
    expect(source).toContain(
      'await installWorkflowWorld({ packageName: "@acme/eve-world", world: workflowWorld });',
    );
    expect(source).not.toContain("resolveLocalWorkflowWorldDataDirectory");
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeGreaterThan(-1);
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeLessThan(
      source.indexOf("await createWorldFromModule("),
    );
  });

  it("checks WORKFLOW_ROLE before it creates the Postgres world, so a prune pod never connects", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/bootstrap.mjs",
      configuredWorld: WORLD_POSTGRES_PACKAGE,
      defaultWorld: "vercel",
    });

    expect(source.indexOf("resolveWorkflowRole();")).toBeGreaterThan(-1);
    expect(source.indexOf("resolveWorkflowRole();")).toBeLessThan(
      source.indexOf("await createWorldFromModule("),
    );
  });

  it("leaves WORKFLOW_ROLE alone for other worlds", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/bootstrap.mjs",
      configuredWorld: "@acme/eve-world",
      defaultWorld: "vercel",
    });

    expect(source).not.toContain("resolveWorkflowRole");
  });

  it("configures the vendored local World with eve's app-local data resolver", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/bootstrap.mjs",
      configuredWorld: undefined,
      defaultWorld: "local",
    });

    expect(source).toMatch(
      /(?:\/@workflow\/world-local\/dist\/index\.js|\/dist\/vendor\/workflow-world-local\.js)/,
    );
    expect(source).toContain("resolveLocalWorkflowWorldDataDirectory(process.cwd())");
    expect(source).toContain("applyLocalWorkflowWorldDeliveryTimeoutDefaults");
    expect(source).toContain("recoverActiveRuns: true");
    expect(source).toContain("assertLocalWorkflowQueueAuthEnforced();");
    expect(source.indexOf("assertLocalWorkflowQueueAuthEnforced();")).toBeLessThan(
      source.indexOf("workflowWorldModule.createWorld"),
    );
    expect(source.indexOf("applyLocalWorkflowWorldDeliveryTimeoutDefaults();")).toBeLessThan(
      source.indexOf("workflowWorldModule.createWorld"),
    );
    expect(source).not.toContain("createWorldFromModule(workflowWorldModule)");
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeGreaterThan(-1);
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeLessThan(
      source.indexOf("await workflowWorldModule.createWorld("),
    );
  });

  it("selects the vendored Vercel World with Workflow's selector", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/bootstrap.mjs",
      configuredWorld: undefined,
      defaultWorld: "vercel",
    });

    expect(source).toMatch(
      /(?:\/@workflow\/world-vercel\/dist\/index\.js|\/dist\/vendor\/workflow-world-vercel\.js)/,
    );
    expect(source).toMatch(/headers: \{ "User-Agent": "eve\/.+" \}/);
    expect(source).not.toContain("authenticateLocalWorkflowDeliveries");
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeGreaterThan(-1);
    expect(source.indexOf('installWorkflowDeploymentId("')).toBeLessThan(
      source.indexOf("await workflowWorldModule.createWorld("),
    );
  });

  it("installs the configured workflow VM before creating the world", () => {
    const source = createWorkflowWorldPluginSource({
      compiledArtifactsBootstrapPath: "/app/.eve/compile/bootstrap.mjs",
      configuredVm: "quickjs",
      configuredWorld: undefined,
      defaultWorld: "local",
    });

    expect(source).toContain("import { installWorkflowVm } from ");
    expect(source.indexOf('installWorkflowVm("quickjs");')).toBeGreaterThan(-1);
    expect(source.indexOf('installWorkflowVm("quickjs");')).toBeLessThan(
      source.indexOf("await workflowWorldModule.createWorld("),
    );
  });
});
