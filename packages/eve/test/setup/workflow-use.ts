const WORKFLOW_MODULE =
  "(?:workflow-test-world|workflow-test-helpers|session-test-helpers|test-session-hosts|workflow-tool-run-harness|durable-session-workflow|rate-limit-workflow|remote-reply-workflow|session-hook-pump-workflow|session-inbox-workflow|nonturn-retry-steps|install-workflow-world|@workflow\\/world|eve\\/workflow|eve\\/experimental\\/workflow|workflow\\/api|workflow\\/runtime|execution\\/workflow-runtime)";

const WORKFLOW_IMPORT = new RegExp(
  `(?:(?:^|\\n)import\\s+(?:[^;]*?\\bfrom\\s+)?|\\bimport\\s*\\(\\s*)["'][^"']*${WORKFLOW_MODULE}[^"']*["']`,
);

const WORKFLOW_TEST_FILE =
  /(?:channel-conformance\/(?:conformance-workflow|harness)\.integration\.test\.ts$|\/session-host\/(?:workflow|differential-workflow)\.integration\.test\.ts$)/;

export function isWorkflowIntegrationTest(file: string, source: string): boolean {
  return WORKFLOW_TEST_FILE.test(file) || WORKFLOW_IMPORT.test(source);
}
