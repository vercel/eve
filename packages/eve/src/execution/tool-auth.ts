import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import { contextStorage } from "#context/container.js";
import { HandleEventKey, ToolChannelKey } from "#context/keys.js";
import { buildDataPublication } from "#harness/session-machine/data.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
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
    const base = buildBaseToolContext({ options, toolName: input.scope });
    const store = contextStorage.getStore();
    const handleEvent = store?.get(HandleEventKey);
    const ctx: ToolContext = {
      ...base,
      messages: options.messages,
      ...(store?.get(ToolChannelKey) ?? {
        channel: { kind: "unknown", metadata: {} },
        to: unavailableChannelTo,
      }),
      getToken: auth.getToken,
      requireAuth: auth.requireAuth,
      emitData: (kind: string, value: JsonValue, emitOptions?: EmitDataOptions) => {
        const turnId = emitOptions?.scope === "session" ? undefined : base.session.turn?.id;
        const publication = buildDataPublication({
          kind,
          value,
          options: emitOptions,
          scope: turnId === undefined ? undefined : { turnId },
        });
        if (handleEvent !== undefined) {
          void Promise.resolve(handleEvent(publication)).catch(() => undefined);
        }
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
