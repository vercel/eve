const WORKFLOW_MODULE =
  "(?:workflow-test-world|workflow-test-helpers|workflow-faults|interrupted-session|session-test-helpers|durable-session-workflow|lock-workflow|rate-limit-workflow|remote-reply-workflow|session-hook-pump-workflow|session-inbox-workflow|install-workflow-world|@workflow\\/world|eve\\/workflow|eve\\/experimental\\/workflow|workflow\\/api|workflow\\/runtime(?:[\"']|\\/(?:runtime|workflow-runtime|workflow-reference))|execution\\/workflow-runtime)";

const WORKFLOW_IMPORT = new RegExp(
  `(?:(?:^|\\n)import\\s+(?:[^;]*?\\bfrom\\s+)?|(?<!\\btypeof\\s+)\\bimport\\s*\\(\\s*)["'][^"']*${WORKFLOW_MODULE}[^"']*["']`,
);

const WORKFLOW_MOCKED_RUNTIME = /\bvi\.mock\(\s*["']#hosts\/workflow\/runtime\/runtime\.js["']/;

const WORKFLOW_TEST_FILE =
  /(?:channel-conformance\/(?:conformance-workflow|harness)\.integration\.test\.ts$|\/session-host\/(?:workflow|differential-workflow)\.integration\.test\.ts$)/;

export function isWorkflowIntegrationTest(file: string, source: string): boolean {
  if (WORKFLOW_TEST_FILE.test(file)) return true;
  if (WORKFLOW_MOCKED_RUNTIME.test(source)) return false;
  return WORKFLOW_IMPORT.test(source);
}
