import { resolvePackageRoot, resolvePackageSourceFilePath } from "#internal/application/package.js";
import { resolveWorkflowTestOutputDirectory } from "#internal/testing/workflow-vitest-plugin.js";
import { WorkflowBundleBuilder } from "#internal/workflow-bundle/builder.js";
import { installEveWorkflowQueueNamespace } from "#internal/workflow/queue-namespace.js";

export const WORKFLOW_TEST_AGENT_NAME = "eve-test";

export default async function setupWorkflowTests(): Promise<void> {
  const packageRoot = resolvePackageRoot();
  const outDir = resolveWorkflowTestOutputDirectory(packageRoot);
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
}
