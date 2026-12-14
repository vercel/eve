import { adoptLegacyStateLayout } from "#backcompat/state-layout/adopt-legacy-state-layout.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { registerCoreHost } from "#context/core-host.js";
import { settleEndingSignIns, stepSignInWaiter } from "#execution/hitl/sign-in-callbacks.js";
import { credentialedModel } from "#execution/model-port/call/credential.js";
import {
  credentialFailureMessage,
  prepareModelSignIn,
} from "#execution/model-port/call/credential-failure.js";
import {
  resolveWebSearchBackend,
  resolveWebSearchProviderTool,
} from "#execution/model-port/provider-tools.js";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { SANDBOX_RULES } from "#execution/model-port/semantic-errors/rules/sandbox.js";
import { WORKFLOW_RULES } from "#execution/model-port/semantic-errors/rules/workflow.js";
import { bindSandboxAbortSignal } from "#sandbox/runtime/abort-bound-session.js";
import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { buildApprovalResponseAuth } from "#execution/tool-auth.js";
import { handleAuthorizationError } from "#connections/runtime/scoped-authorization.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import * as runtimeContextKeys from "#runtime/sessions/runtime-context-keys.js";
import { eveGlobal } from "#shared/eve-global.js";
import { eveLoggingTelemetrySink } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";

const CORE_HOST_REALM = import.meta.url.endsWith(".ts") ? ":src" : "";
const registration = eveGlobal(`eve.core-host-registered${CORE_HOST_REALM}`, () => ({
  done: false,
}));
let localRegistered = false;

export function ensureEveCoreHostRegistered(): void {
  if (!localRegistered) {
    localRegistered = true;
    registerSemanticErrorRules([...GATEWAY_RULES, ...WORKFLOW_RULES, ...SANDBOX_RULES]);
    registerStreamContractChecker();
  }
  if (registration.done) return;
  registration.done = true;
  registerCoreHost({
    attachments: {
      bindSandboxAbortSignal,
      forwardSessionFastPaths,
      hydrateSandboxAttachments,
      stageAttachmentsToSandbox,
      stageHistoryAttachments,
      stageToolResultMedia,
    },
    authorization: {
      settleEndingSignIns,
      buildApprovalResponseAuth,
      handleAuthorizationError,
      stepSignInWaiter,
    },
    modelCredentials: {
      credentialedModel: (resolved) => credentialedModel(resolved as never),
      credentialFailureMessage,
      prepareModelSignIn,
    },
    sessionAgentResolver: {
      adoptLegacyStateLayout: (data, bundle) => adoptLegacyStateLayout(data, bundle as never),
      resolveSessionAgent: (reference) =>
        runtimeContextKeys.resolveSessionAgent(reference as never),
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
