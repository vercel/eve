const WORKFLOW_MODULE =
  "(?:workflow-test-world|workflow-test-helpers|workflow-tool-fixtures|session-test-helpers|entry-test-helpers|test-session-hosts|workflow-tool-run-harness|channel-conformance|durable-session-workflow|interrupted-session|rate-limit-workflow|remote-reply-workflow|session-hook-pump-workflow|session-inbox-workflow|nonturn-retry-steps|install-workflow-world|@workflow\\/world|eve\\/workflow|eve\\/experimental\\/workflow|workflow\\/api|workflow\\/runtime|execution\\/workflow-runtime)";

const WORKFLOW_IMPORT = new RegExp(
  `(?:(?:^|\\n)import\\s+(?:[^;]*?\\bfrom\\s+)?|\\bimport\\s*\\(\\s*)["'][^"']*${WORKFLOW_MODULE}[^"']*["']`,
);

const WORKFLOW_TEST_FILE = /(?:conformance(?:-[\w-]+)?\.integration\.test\.ts$|\/session-host\/)/;

export function isWorkflowIntegrationTest(file: string, source: string): boolean {
  return WORKFLOW_TEST_FILE.test(file) || WORKFLOW_IMPORT.test(source);
}
