import { buildCallbackContext } from "#context/build-callback-context.js";
import type { SessionContext } from "#context/session-context.js";
import { resolvedCoreHost } from "#execution/core-host.js";
import type { SandboxEnvironment } from "#context/sandbox-environment.js";
import type { ToolExecuteOptions } from "#tools/definition.js";

type BaseToolContext = SessionContext & {
  readonly abortSignal: AbortSignal;
  readonly callId: string;
  readonly toolName: string;
};

export function buildBaseToolContext(input: {
  readonly options: Pick<ToolExecuteOptions, "abortSignal" | "toolCallId">;
  readonly toolName: string;
}): BaseToolContext {
  const callbackContext = buildCallbackContext();
  const signal = input.options.abortSignal ?? new AbortController().signal;

  const getSandbox = (async (environment?: SandboxEnvironment) => {
    const session = await (environment === undefined
      ? callbackContext.getSandbox()
      : callbackContext.getSandbox(environment));
    const bind = resolvedCoreHost().attachments.bindSandboxAbortSignal;
    return bind === undefined ? session : bind(session, signal);
  }) as SessionContext["getSandbox"];

  return {
    ...callbackContext,
    abortSignal: signal,
    callId: input.options.toolCallId,
    getSandbox,
    toolName: input.toolName,
  };
}
