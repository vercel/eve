import { rm } from "node:fs/promises";
import { join } from "node:path";

import { resolvePackageRoot, resolvePackageSourceFilePath } from "#internal/application/package.js";
import { resolveWorkflowTestOutputDirectory } from "#internal/testing/workflow-vitest-plugin.js";
import { WorkflowBundleBuilder } from "#internal/workflow-bundle/builder.js";
import { installEveWorkflowQueueNamespace } from "#internal/workflow/queue-namespace.js";

export const WORKFLOW_TEST_AGENT_NAME = "eve-test";

const SETUP_PROMISE = Symbol.for("eve.testing.workflow-global-setup");

export default async function setupWorkflowTests(): Promise<() => void> {
  const store = globalThis as { [SETUP_PROMISE]?: Promise<void> };
  const promise = (store[SETUP_PROMISE] ??= (async () => {
    const packageRoot = resolvePackageRoot();
    const outDir = resolveWorkflowTestOutputDirectory(packageRoot);
    await Promise.all([
      rm(outDir, { force: true, recursive: true }),
      rm(join(packageRoot, ".eve"), { force: true, recursive: true }),
    ]);

    const compiledArtifactsBootstrapPath = resolvePackageSourceFilePath(
      "test/setup/compiled-artifacts-bootstrap.mjs",
    );
    installEveWorkflowQueueNamespace(WORKFLOW_TEST_AGENT_NAME);

    const builder = new WorkflowBundleBuilder({
      agentName: WORKFLOW_TEST_AGENT_NAME,
      appRoot: packageRoot,
      compiledArtifactsBootstrapPath,
      includeTestFixtures: true,
      outDir,
      rootDir: packageRoot,
    });

    await builder.build();
  })());

  try {
    await promise;
  } catch (error) {
    if (store[SETUP_PROMISE] === promise) delete store[SETUP_PROMISE];
    throw error;
  }

  return () => {
    if (store[SETUP_PROMISE] === promise) delete store[SETUP_PROMISE];
  };
}
