const WORKFLOW_MODULE =
  "(?:workflow-test-world|workflow-test-helpers|workflow-tool-fixtures|stamped-workflow-body|session-test-helpers|entry-test-helpers|test-session-hosts|definition-session|workflow-tool-run-harness|channel-conformance|durable-session-workflow|interrupted-session|rate-limit-workflow|remote-reply-workflow|session-hook-pump-workflow|session-inbox-workflow|nonturn-retry-steps|session-state-step|local-world-database|install-workflow-world|@workflow\\/world|internal\\/workflow\\/runtime|eve\\/workflow|eve\\/experimental\\/workflow|workflow\\/api|workflow\\/runtime|execution\\/workflow-runtime)";

const WORKFLOW_STATIC_IMPORT = new RegExp(
  `(?:^|\\n)import\\s+(?:[^;]*?\\bfrom\\s+)?["'][^"']*${WORKFLOW_MODULE}[^"']*["']`,
);

const WORKFLOW_DYNAMIC_IMPORT = new RegExp(
  `\\bimport\\s*\\(\\s*["'][^"']*${WORKFLOW_MODULE}[^"']*["']\\s*\\)`,
);

const WORKFLOW_DIRECT_CALL =
  /\b(?:createWorkflowRuntime|createWorkflowToolRuntime|currentTestWorld|openTestWorld|installWorkflowWorld|createLocalWorld)\s*\(/;

const WORKFLOW_TEST_FILE = /(?:conformance(?:-[\w-]+)?\.integration\.test\.ts$|\/session-host\/)/;

export function isWorkflowIntegrationTest(file: string, source: string): boolean {
  return (
    WORKFLOW_TEST_FILE.test(file) ||
    WORKFLOW_STATIC_IMPORT.test(source) ||
    WORKFLOW_DYNAMIC_IMPORT.test(source) ||
    WORKFLOW_DIRECT_CALL.test(source)
  );
}
