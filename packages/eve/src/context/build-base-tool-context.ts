import { boundSessionsOf, buildCallbackContext } from "#context/build-callback-context.js";
import type { SessionContext } from "#context/session-context.js";
import { hostOf, type SandboxLifecyclePort } from "#context/core-host.js";
import { EMPTY_TOOL_DIRECTORY, type ToolDirectory } from "#shared/harness-definition.js";
import type { SandboxEnvironment } from "#shared/sandbox-session.js";
import type { ToolExecuteOptions } from "#tools/definition.js";

type BaseToolContext = SessionContext & {
  readonly abortSignal: AbortSignal;
  readonly callId: string;
  readonly sessions?: import("#execution/core/sessions-port.js").ChildSessionsPort;
  readonly toolDirectory: ToolDirectory;
  readonly toolName: string;
};

export function buildBaseToolContext(input: {
  readonly options: Pick<
    ToolExecuteOptions,
    "abortSignal" | "ctx" | "toolCallId" | "toolDirectory"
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

  const sessions = boundSessionsOf(input.options.ctx, input.options.toolCallId);
  return {
    ...callbackContext,
    abortSignal: signal,
    callId: input.options.toolCallId,
    getSandbox,
    ...(sessions !== undefined && { sessions }),
    toolDirectory: input.options.toolDirectory ?? EMPTY_TOOL_DIRECTORY,
    toolName: input.toolName,
  };
}
