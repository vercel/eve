import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import { contextStorage } from "#context/container.js";
import { ToolChannelKey } from "#context/keys.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ApprovalResponseAuth } from "#approval/definition.js";
import type {
  ApprovedCall,
  ToolAuthOptions,
  ToolContext,
  ToolExecuteOptions,
} from "#tools/definition.js";
import { createAuthorizationContext } from "#runtime/authorization-context.js";
import { handleAuthorizationError } from "#runtime/connections/scoped-authorization.js";

type ToolExecuteWithAuthInput<TInput> = {
  readonly scope: string;
  readonly execute: (toolInput: TInput, ctx: ToolContext) => unknown;
};

export function createToolExecuteWithAuth<TInput>(input: ToolExecuteWithAuthInput<TInput>) {
  return (toolInput: TInput, options: ToolExecuteOptions) => {
    const auth = createAuthorizationContext({ scope: input.scope });
    const ctx: ToolContext = {
      ...buildBaseToolContext({ options, toolName: input.scope }),
      messages: options.messages,
      ...(contextStorage.getStore()?.get(ToolChannelKey) ?? {
        channel: { kind: "unknown", metadata: {} },
        to: unavailableChannelTo,
      }),
      getToken: auth.getToken,
      requireAuth: auth.requireAuth,
      step: async (_name, fn) => await fn(),
      sleep: () => {
        throw new Error(`Tool "${input.scope}" called ctx.sleep() outside a durable tool runner.`);
      },
      hook: () => {
        throw new Error(`Tool "${input.scope}" called ctx.hook() outside a durable tool runner.`);
      },
      ask: () => {
        throw new Error(`Tool "${input.scope}" called ctx.ask() outside a durable tool runner.`);
      },
      continueAsNew: () => {
        throw new Error(
          `Tool "${input.scope}" called ctx.continueAsNew() outside a durable tool runner.`,
        );
      },
      ...(options.approval !== undefined && {
        approval: approvalOf(options.approval.responder, auth),
      }),
    };
    return auth.run(() => {
      return input.execute(toolInput, ctx);
    });
  };
}

const unavailableChannelTo: CrossChannelToFn = () => {
  throw new Error("ctx.to() is only available while a session's turn runs the tool.");
};

function approvalOf(
  responder: SessionAuthContext,
  auth: ReturnType<typeof createAuthorizationContext>,
): ApprovedCall {
  return {
    responder: {
      ...responder,
      getToken: (provider, options) => auth.getResponderToken(responder, provider, options),
    },
  };
}

export function buildApprovalResponseAuth(input: {
  readonly responder: SessionAuthContext;
  readonly scope: string;
}): ApprovalResponseAuth {
  const auth = createAuthorizationContext({ scope: input.scope, boundResponder: input.responder });
  return {
    getToken: (provider, options) =>
      auth.getToken(provider, namespaceApprovalAuthOptions(input.scope, options)),
    requireAuth: (provider, options) =>
      auth.requireAuth(provider, namespaceApprovalAuthOptions(input.scope, options)),
  };
}

function namespaceApprovalAuthOptions(
  scope: string,
  options: ToolAuthOptions | undefined,
): ToolAuthOptions | undefined {
  return options?.authKey === undefined
    ? options
    : { ...options, authKey: `${scope}:${options.authKey}` };
}

export async function handleApprovalResponsePolicyError(error: unknown): Promise<unknown> {
  return await handleAuthorizationError(error);
}
