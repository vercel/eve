import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { CORE_HOST_REALM, registerCoreHost, type CoreHost } from "#context/core-host.js";
import { eveModelErrorsPort } from "#execution/model-port/call/gateway-errors.js";
import { eveGatewayModelPort } from "#internal/gateway-model.js";
import {
  nativeCompactionFor,
  prepareNativeCompactionRequest,
  unreadableCompactionWarning,
} from "#execution/model-port/model-profile.js";
import {
  resolveWebSearchBackend,
  resolveWebSearchProviderTool,
} from "#execution/model-port/provider-tools.js";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { MODEL_PROVIDER_RULES } from "#execution/model-port/semantic-errors/rules/model-provider.js";
import { SANDBOX_RULES } from "#execution/model-port/semantic-errors/rules/sandbox.js";
import { SYSTEM_RULES } from "#execution/model-port/semantic-errors/rules/system.js";
import { WORKFLOW_RULES } from "#execution/model-port/semantic-errors/rules/workflow.js";
import { bindSandboxAbortSignal } from "#sandbox/runtime/abort-bound-session.js";
import {
  isSandboxFrameworkTool,
  withRuntimeSandboxLifecycle,
} from "#sandbox/runtime/lifecycle-proxy.js";
import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import { createEveAuthPorts } from "#connections/auth-ports.js";
import { eveGlobal } from "#shared/eve-global.js";
import { normalizeProviderToolHistory } from "#shared/provider-tool-history.js";
import { codeModeTool } from "#execution/code-mode/harness.js";
import { registerBuiltinResumableFallback } from "#execution/core/tool-registration.js";
import { eveLoggingTelemetrySink } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { agent as defaultAgentTool } from "#tools/framework/agent.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { bash } from "#tools/provided/bash.js";

const registration = eveGlobal(`eve.core-host-registered${CORE_HOST_REALM}`, () => ({
  done: false,
}));
let localRegistered = false;

export function createEveCoreHost(): CoreHost {
  return {
    ...createEveAuthPorts(),
    host: {
      attachments: {
        hydrateSandboxAttachments,
        stageAttachmentsToSandbox,
        stageHistoryAttachments,
        stageToolResultMedia,
      },
      sandbox: {
        bindSandboxAbortSignal,
        forwardSessionFastPaths,
        isSandboxFrameworkTool,
        wrapSandboxLifecycle: withRuntimeSandboxLifecycle,
      },
    },
    provider: {
      gateway: eveGatewayModelPort,
      modelErrors: eveModelErrorsPort,
      nativeCompaction: {
        nativeFor: nativeCompactionFor,
        prepareNative: prepareNativeCompactionRequest,
        warnUnreadable: unreadableCompactionWarning,
      },
      normalizeProviderToolHistory,
      webSearchProvider: {
        resolveWebSearchBackend,
        resolveWebSearchProviderTool: (backend, selection) =>
          resolveWebSearchProviderTool(backend as never, selection),
      },
    },
    telemetry: {
      ...eveLoggingTelemetrySink,
      packageUserAgent: () => {
        const { name, version } = resolveInstalledPackageInfo();
        return `${name}/${version}`;
      },
    },
  };
}

export function ensureEveCoreHostRegistered(): void {
  if (!localRegistered) {
    localRegistered = true;
    registerSemanticErrorRules([
      ...GATEWAY_RULES,
      ...WORKFLOW_RULES,
      ...SANDBOX_RULES,
      ...MODEL_PROVIDER_RULES,
      ...SYSTEM_RULES,
    ]);
    registerStreamContractChecker();
    registerBuiltinResumableFallback("eve:ask_question", () => DEFAULT_ASK_QUESTION);
    registerBuiltinResumableFallback("eve:sleep", () => DEFAULT_SLEEP);
    registerBuiltinResumableFallback("eve:bash", () => bash);
    registerBuiltinResumableFallback("eve:agent", () => defaultAgentTool);
    registerBuiltinResumableFallback("eve:agent_router", () => agentRouter());
    registerBuiltinResumableFallback("eve:code_mode", (meta) => {
      const exclude = Array.isArray(meta?.exclude)
        ? meta.exclude.filter((entry): entry is string => typeof entry === "string")
        : undefined;
      return codeModeTool({
        ...(exclude !== undefined && { exclude }),
        ...(typeof meta?.maxSubagents === "number" && { maxSubagents: meta.maxSubagents }),
      });
    });
  }
  if (registration.done) return;
  registration.done = true;
  registerCoreHost(createEveCoreHost());
}

ensureEveCoreHostRegistered();
