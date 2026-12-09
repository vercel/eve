import { adoptLegacyStateLayout } from "#backcompat/state-layout/adopt-legacy-state-layout.js";
import { resolveEveDynamicModel } from "#definitions/compiled-stack.js";
import {
  hydrateSandboxAttachments,
  moveToolResultFilesToUserMessages,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { registerCoreHost } from "#execution/core-host.js";
import { applyEndingSignIns, stepSignInWaiter } from "#execution/hitl/sign-in-callbacks.js";
import { builtinProviderTools } from "#execution/model-port/builtin-provider-tools.js";
import { credentialedModel } from "#execution/model-port/call/credential.js";
import {
  failModelCredential,
  pauseForModelSignIn,
} from "#execution/model-port/call/credential-failure.js";
import {
  resolveWebSearchBackend,
  resolveWebSearchProviderTool,
} from "#execution/model-port/provider-tools.js";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { SANDBOX_RULES } from "#execution/model-port/semantic-errors/rules/sandbox.js";
import { WORKFLOW_RULES } from "#execution/model-port/semantic-errors/rules/workflow.js";
import { bindSandboxAbortSignal } from "#execution/sandbox/abort-bound-session.js";
import { forwardSessionFastPaths } from "#execution/sandbox/internal-shell.js";
import { dispatchCalls } from "#execution/tasks/dispatch.js";
import { appendTaskContext, workingTaskIds } from "#execution/tasks/model-step.js";
import { renderFinalOutputWhileWorkingError } from "#execution/tasks/render.js";
import { readTaskTable, takeTaskResults, writeTaskTable } from "#execution/tasks/table.js";
import {
  buildApprovalResponseAuth,
  handleApprovalResponsePolicyError,
} from "#execution/tool-auth.js";
import { decideWithTracing } from "#instrumentation/decide.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import * as runtimeContextKeys from "#runtime/sessions/runtime-context-keys.js";
import { createCfworkerJsonSchemaValidator } from "#tools/json-schema-validator.js";
import { eveLoggingTelemetrySink } from "#tracing/eve/logging-telemetry-sink.js";

let registered = false;

export function ensureEveCoreHostRegistered(): void {
  if (registered) return;
  registered = true;
  registerSemanticErrorRules([...GATEWAY_RULES, ...WORKFLOW_RULES, ...SANDBOX_RULES]);
  registerStreamContractChecker();
  registerCoreHost({
    attachments: {
      bindSandboxAbortSignal,
      forwardSessionFastPaths,
      hydrateSandboxAttachments,
      moveToolResultFilesToUserMessages,
      stageAttachmentsToSandbox,
      stageHistoryAttachments,
      stageToolResultMedia,
    },
    backgroundTasks: {
      appendTaskContext,
      clearTaskResults: (session) =>
        writeTaskTable(session, takeTaskResults(readTaskTable(session.state)).table),
      dispatchCalls,
      renderFinalOutputWhileWorkingError,
      workingTaskIds,
    },
    decideRunner: (options, purpose) => decideWithTracing(options as never, purpose as never),
    hitlExtras: {
      applyEndingSignIns,
      buildApprovalResponseAuth,
      handleApprovalResponsePolicyError,
      stepSignInWaiter,
    },
    modelCredentials: {
      credentialedModel: (resolved) => credentialedModel(resolved as never),
      failModelCredential,
      pauseForModelSignIn,
    },
    providerTools: builtinProviderTools,
    rawJsonSchemaValidator: createCfworkerJsonSchemaValidator,
    resolveDynamicModel: resolveEveDynamicModel,
    sessionAgentResolver: {
      adoptLegacyStateLayout,
      resolveSessionAgent: (reference) => runtimeContextKeys.resolveSessionAgent(reference),
    },
    telemetry: {
      ...eveLoggingTelemetrySink,
      packageUserAgent: () => {
        const { name, version } = resolveInstalledPackageInfo();
        return `${name}/${version}`;
      },
    },
    webSearchProvider: {
      resolveWebSearchBackend,
      resolveWebSearchProviderTool: (backend) => resolveWebSearchProviderTool(backend as never),
    },
  });
}

ensureEveCoreHostRegistered();
