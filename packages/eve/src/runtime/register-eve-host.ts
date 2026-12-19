import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { registerCoreHost } from "#context/core-host.js";
import { defaultCompaction } from "#execution/compaction/strategies/default.js";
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
import { createEveAuthPorts } from "#runtime/auth-ports.js";
import { eveGlobal } from "#shared/eve-global.js";
import { normalizeProviderToolHistory } from "#shared/provider-tool-history.js";
import { isTaskPromotion, readTaskPromotionCancel } from "#tools/task-handoff.js";
import { eveLoggingTelemetrySink } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";

const CORE_HOST_REALM = import.meta.url.endsWith(".ts") ? ":src" : "";
const registration = eveGlobal(`eve.core-host-registered${CORE_HOST_REALM}`, () => ({
  done: false,
}));
let localRegistered = false;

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
  }
  if (registration.done) return;
  registration.done = true;
  registerCoreHost({
    ...createEveAuthPorts(),
    host: {
      attachments: {
        bindSandboxAbortSignal,
        forwardSessionFastPaths,
        hydrateSandboxAttachments,
        isSandboxFrameworkTool,
        stageAttachmentsToSandbox,
        stageHistoryAttachments,
        stageToolResultMedia,
        wrapSandboxLifecycle: withRuntimeSandboxLifecycle,
      },
      inspectTaskPromotion: (value) => {
        if (!isTaskPromotion(value)) return undefined;
        const onCancel = readTaskPromotionCancel(value);
        return {
          handoff: value.handoff,
          ...(onCancel !== undefined && { onCancel }),
          ...(value.preview !== undefined && { preview: value.preview }),
          workflowId: value.workflowId,
        };
      },
    },
    provider: {
      gateway: eveGatewayModelPort,
      modelErrors: eveModelErrorsPort,
      nativeCompaction: {
        defaultStrategy: defaultCompaction,
        nativeFor: nativeCompactionFor,
        prepareNative: prepareNativeCompactionRequest,
        warnUnreadable: unreadableCompactionWarning,
      },
      normalizeProviderToolHistory,
      webSearchProvider: {
        resolveWebSearchBackend,
        resolveWebSearchProviderTool: (backend) => resolveWebSearchProviderTool(backend as never),
      },
    },
    telemetry: {
      ...eveLoggingTelemetrySink,
      packageUserAgent: () => {
        const { name, version } = resolveInstalledPackageInfo();
        return `${name}/${version}`;
      },
    },
  });
}

ensureEveCoreHostRegistered();
