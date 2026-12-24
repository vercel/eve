import { posix, win32 } from "node:path";

function relativePackagePath(
  path: Pick<typeof posix, "relative" | "isAbsolute">,
  packageRoot: string,
  file: string,
): string {
  const root = packageRoot.replaceAll("\\", "/");
  const direct = path.relative(root, file).replaceAll("\\", "/");
  if (!direct.startsWith("../") && direct !== ".." && !path.isAbsolute(direct)) return direct;
  const trimmed = root.replace(/\/+$/, "");
  const lowerRoot = trimmed.toLowerCase();
  const lowerFile = file.toLowerCase();
  if (lowerFile === lowerRoot) return ".";
  if (lowerFile.startsWith(`${lowerRoot}/`)) return file.slice(trimmed.length + 1);
  return direct;
}

export function workflowTransformFilename(
  projectRoot: string,
  absolutePath: string,
  packageRoot: string,
): string {
  const file = absolutePath.replaceAll("\\", "/");
  const path = /^(?:[a-z]:\/|\/\/)/i.test(file) ? win32 : posix;
  const packagePath = relativePackagePath(path, packageRoot, file);
  const prefix = path === win32 ? /^(?:dist\/)?src\//i : /^(?:dist\/)?src\//;
  if (prefix.test(packagePath)) return packagePath.replace(prefix, (match) => match.toLowerCase());

  const relative = path.relative(projectRoot.replaceAll("\\", "/"), file).replaceAll("\\", "/");
  if (path.isAbsolute(relative) || relative.includes(":")) return path.basename(file);
  return relative.replace(/^(?:\.\.\/)+/, "") || ".";
}

const LEGACY_WORKFLOW_FILES = new Map([
  ["backcompat/v26/legacy-agent-models/workflow", "runtime/subagents/workflow"],
  ["backcompat/v26/legacy-agent-router/workflow", "execution/tools/agent-router-workflow"],
  ["hosts/workflow/agent-sessions/steps", "execution/agent-sessions/steps"],
  ["hosts/workflow/code-mode/agent-call", "execution/code-mode/agent-call"],
  ["hosts/workflow/dynamic-workflow/program-step", "execution/dynamic-workflow/program-step"],
  ["hosts/workflow/dynamic-workflow/security-step", "execution/dynamic-workflow/security-step"],
  ["hosts/workflow/dynamic-workflow/tool", "execution/dynamic-workflow/tool"],
  ["hosts/workflow/host/dispatch-step", "execution/workflow-host/dispatch-step"],
  ["hosts/workflow/host/turn-step", "execution/workflow-host/turn-step"],
  ["hosts/workflow/runtime/builtins", "internal/workflow/builtins"],
  ["hosts/workflow/runtime/close-session-stream-step", "execution/close-session-stream-step"],
  ["hosts/workflow/runtime/continuation-conflict-step", "execution/continuation-conflict-step"],
  ["hosts/workflow/runtime/coordination-dispatch-step", "execution/coordination-dispatch-step"],
  ["hosts/workflow/runtime/proxied-deliver-step", "execution/proxied-deliver-step"],
  [
    "hosts/workflow/runtime/report-dropped-wire-payload-step",
    "execution/report-dropped-wire-payload-step",
  ],
  ["hosts/workflow/runtime/settle-cancelled-turn-step", "execution/settle-cancelled-turn-step"],
  [
    "hosts/workflow/runtime/terminal-session-completion-step",
    "execution/terminal-session-completion-step",
  ],
  [
    "hosts/workflow/runtime/terminal-session-failure-step",
    "execution/terminal-session-failure-step",
  ],
  [
    "hosts/workflow/runtime/terminate-child-sessions-step",
    "execution/terminate-child-sessions-step",
  ],
  ["hosts/workflow/sandbox/bash-job-steps", "execution/sandbox/bash-job-steps"],
  ["hosts/workflow/sandbox/bash-job-workflow", "execution/sandbox/bash-job-workflow"],
  ["hosts/workflow/session/end-sandbox-step", "execution/session/end-sandbox-step"],
  ["hosts/workflow/session/entry", "execution/session/entry"],
  ["hosts/workflow/session/handoff-steps", "execution/session/handoff-steps"],
  ["hosts/workflow/session/idle-sandbox-step", "execution/session/idle-sandbox-step"],
  ["hosts/workflow/session/ingest-delivery-step", "execution/session/ingest-delivery-step"],
  ["hosts/workflow/session/prewarm-step", "execution/session/prewarm-step"],
  [
    "hosts/workflow/session/settle-control-delivery-step",
    "execution/session/settle-control-delivery-step",
  ],
  [
    "hosts/workflow/session/settle-duplicate-delivery-step",
    "execution/session/settle-duplicate-delivery-step",
  ],
  ["hosts/workflow/session/task-tool-tracing-step", "execution/session/task-tool-tracing-step"],
  ["hosts/workflow/session/timeout-steps", "execution/session/timeout-steps"],
  ["hosts/workflow/session/timeout-workflow", "execution/session/timeout-workflow"],
  ["hosts/workflow/subagents/adapter", "subagents/adapter"],
  ["hosts/workflow/subagents/event-proxy-step", "subagents/event-proxy-step"],
  ["hosts/workflow/subagents/parent-notification", "subagents/parent-notification"],
  ["hosts/workflow/subagents/workflow", "runtime/subagents/workflow"],
  ["hosts/workflow/subscriptions/steps", "runtime/subscriptions/steps"],
  ["hosts/workflow/subscriptions/workflow", "runtime/subscriptions/workflow"],
  ["hosts/workflow/tasks/steps", "execution/tasks/steps"],
  ["hosts/workflow/tool-stubs/steps", "execution/tool-stubs/steps"],
  [
    "hosts/workflow/tools/apply-run-messages-step",
    "execution/tools/workflow/apply-run-messages-step",
  ],
  ["hosts/workflow/tools/interrupt", "execution/tools/workflow/interrupt"],
  ["hosts/workflow/tools/provided/ask-question-workflow", "tools/provided/ask-question-workflow"],
  ["hosts/workflow/tools/provided/sleep-workflow", "tools/provided/sleep-workflow"],
  ["hosts/workflow/tools/resume-hook-step", "execution/tools/workflow/resume-hook-step"],
  ["hosts/workflow/tools/withdraw-step", "execution/tools/workflow/withdraw-step"],
  ["hosts/workflow/tools/workflow", "execution/tools/workflow/workflow"],
]);

export function preserveFrameworkWorkflowFilename(filename: string): string {
  const match = /^(.*\bsrc\/)((?:hosts\/workflow|backcompat)\/.+?)(\.[cm]?[jt]sx?)$/.exec(filename);
  if (match === null) return filename;
  const [, prefix, module, extension] = match;
  const legacy = LEGACY_WORKFLOW_FILES.get(module!);
  return legacy === undefined ? filename : `${prefix}${legacy}${extension}`;
}

export function compareFrameworkWorkflowFilenames(left: string, right: string): number {
  const a = preserveFrameworkWorkflowFilename(left.replaceAll("\\", "/"));
  const b = preserveFrameworkWorkflowFilename(right.replaceAll("\\", "/"));
  if (a !== b) return a < b ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}
