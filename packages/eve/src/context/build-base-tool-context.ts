import { buildCallbackContext } from "#context/build-callback-context.js";
import type { SessionContext } from "#context/session-context.js";
import { hostOf, type SandboxLifecyclePort } from "#context/core-host.js";
import { EMPTY_TOOL_DIRECTORY, type ToolDirectory } from "#shared/harness-definition.js";
import type { SandboxEnvironment } from "#shared/sandbox-session.js";
import type { ToolExecuteOptions } from "#tools/definition.js";

type BaseToolContext = SessionContext & {
  readonly abortSignal: AbortSignal;
  readonly allowTaskPromotion?: boolean;
  readonly callId: string;
  readonly toolDirectory: ToolDirectory;
  readonly toolName: string;
};

export function buildBaseToolContext(input: {
  readonly options: Pick<
    ToolExecuteOptions,
    "abortSignal" | "allowTaskPromotion" | "ctx" | "toolCallId" | "toolDirectory"
  >;
  readonly sandbox?: SandboxLifecyclePort;
  readonly toolName: string;
}): BaseToolContext {
  const callbackContext = buildCallbackContext(input.options.ctx, input.sandbox);
  const signal = input.options.abortSignal ?? new AbortController().signal;

  const getSandbox = (async (environment?: SandboxEnvironment) => {
    const session = await (environment === undefined
      ? callbackContext.getSandbox()
      : callbackContext.getSandbox(environment));
    const bind = (input.sandbox ?? hostOf(input.options.ctx).host?.sandbox)?.bindSandboxAbortSignal;
    return bind === undefined ? session : bind(session, signal);
  }) as SessionContext["getSandbox"];

  return {
    ...callbackContext,
    ...(input.options.allowTaskPromotion !== undefined && {
      allowTaskPromotion: input.options.allowTaskPromotion,
    }),
    abortSignal: signal,
    callId: input.options.toolCallId,
    getSandbox,
    toolDirectory: input.options.toolDirectory ?? EMPTY_TOOL_DIRECTORY,
    toolName: input.toolName,
  };
}
