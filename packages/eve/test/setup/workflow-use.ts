const WORKFLOW_TEST_USE =
  /workflow-test-world|workflow-test-helpers|workflow-tool-fixtures|stamped-workflow-body|session-test-helpers|entry-test-helpers|test-session-hosts|definition-session|internal\/testing\/kernel|createWorkflowRuntime|createWorkflowToolRuntime|defineWorkflowTool|workflow-tool-run-harness|channel-conformance|durable-session-workflow|workflow-vitest-plugin|workflow-bundle-sharing|workflow-teardown|session-host\/|interrupted-session|rate-limit-workflow|remote-reply-workflow|session-hook-pump-workflow|session-inbox-workflow|nonturn-retry-steps|session-state-step|local-world-database|currentTestWorld|openTestWorld|\bgetWorld\(|\bgetRun\(|installWorkflowWorld|createLocalWorld|@workflow\/world|internal\/workflow\/runtime|eve\/workflow|eve\/experimental\/workflow|workflow\/api|workflow\/runtime|["']use (?:workflow|step)["']/;

const WORKFLOW_TEST_FILE = /(?:conformance(?:-[\w-]+)?\.integration\.test\.ts$|\/session-host\/)/;

export function isWorkflowIntegrationTest(file: string, source: string): boolean {
  return WORKFLOW_TEST_FILE.test(file) || WORKFLOW_TEST_USE.test(source);
}
