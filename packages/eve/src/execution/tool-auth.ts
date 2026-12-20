import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import type { CrossChannelToFn } from "#channel/cross-channel-receive.js";
import type { AlsContext } from "#context/container.js";
import { HandleEventKey, SandboxKey, ToolChannelKey } from "#context/keys.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ApprovalResponseAuth } from "#approval/definition.js";
import type {
  ApprovedCall,
  ToolAuthOptions,
  ToolAuthProvider,
  ToolContext,
  ToolExecuteOptions,
} from "#tools/definition.js";
import {
  createAuthorizationContext,
  createPrewarmTokenResolver,
} from "#connections/authorization-context.js";

const TOOL_PREWARM = Symbol.for("eve.tool-prewarm");

export type ToolPrewarmFn = (ctx: {
  readonly abortSignal: AbortSignal;
  getSandbox(): Promise<void>;
  getToken(provider: ToolAuthProvider, options?: ToolAuthOptions): Promise<void>;
}) => void | Promise<void>;

export function readToolPrewarm(value: unknown): ToolPrewarmFn | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const prewarm = Reflect.get(value, TOOL_PREWARM);
  return typeof prewarm === "function" ? (prewarm as ToolPrewarmFn) : undefined;
}

type ToolExecuteWithAuthInput<TInput> = {
  readonly scope: string;
  readonly execute: (toolInput: TInput, ctx: ToolContext) => unknown;
};

export function createToolExecuteWithAuth<TInput>(input: ToolExecuteWithAuthInput<TInput>) {
  return (toolInput: TInput, options: ToolExecuteOptions) => {
    const auth = createAuthorizationContext({ scope: input.scope });
    const base = buildBaseToolContext({ options, toolName: input.scope });
    const alsCtx = options.ctx;
    const handleEvent = alsCtx?.get(HandleEventKey);
    let settled = false;
    const pendingEmissions: Promise<void>[] = [];
    const ctx: ToolContext = {
      ...base,
      messages: options.messages,
      ...(alsCtx?.get(ToolChannelKey) ?? {
        channel: { kind: "unknown", metadata: {} },
        to: unavailableChannelTo,
      }),
      getToken: auth.getToken,
      requireAuth: auth.requireAuth,
      emitData: (kind: string, value: JsonValue, emitOptions?: EmitDataOptions) => {
        if (settled) {
          throw new Error(
            `Tool "${input.scope}" called ctx.emitData() after its execution settled. Await the work that calls it before returning.`,
          );
        }
        if (emitOptions?.scope === "turn" && base.session.turn?.id === undefined) {
          throw new Error(
            `Tool "${input.scope}" called ctx.emitData() with { scope: "turn" } while no turn is active. Omit scope or pass { scope: "session" }.`,
          );
        }
        const turnId = emitOptions?.scope === "session" ? undefined : base.session.turn?.id;
        const publication = commitDataFact(
          validateCustomDataPayload(kind, value, emitOptions),
          turnId === undefined ? undefined : { turnId },
        );
        if (handleEvent !== undefined) {
          let pending: Promise<void>;
          try {
            pending = Promise.resolve(handleEvent(publication));
          } catch (error) {
            pending = Promise.reject(error);
          }
          pending.catch(() => undefined);
          pendingEmissions.push(pending);
        }
      },
      ...(options.approval !== undefined && {
        approval: approvalOf(options.approval.responder, auth),
      }),
    };
    const settle = (ok: boolean): Promise<void> | undefined => {
      settled = true;
      if (pendingEmissions.length === 0) return undefined;
      return Promise.allSettled(pendingEmissions).then((results) => {
        if (!ok) return;
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failure !== undefined) throw failure.reason;
      });
    };
    const wrapIterable = async function* (iterable: AsyncIterable<unknown>) {
      let ok = false;
      try {
        yield* iterable;
        ok = true;
      } finally {
        await settle(ok);
      }
    };
    return auth.run(() => {
      try {
        const result = input.execute(toolInput, ctx);
        if (isAsyncIterable(result)) return wrapIterable(result);
        if (result instanceof Promise) {
          return result.then(
            (value) => settle(true)?.then(() => value) ?? value,
            (error) => settle(false)?.then(() => Promise.reject(error)) ?? Promise.reject(error),
          );
        }
        return settle(true)?.then(() => result) ?? result;
      } catch (error) {
        const pending = settle(false);
        if (pending !== undefined) return pending.then(() => Promise.reject(error));
        throw error;
      }
    });
  };
}

export function createToolPrewarmWithAuth(input: {
  readonly prewarm: ToolPrewarmFn;
  readonly scope: string;
}): (options: { readonly abortSignal: AbortSignal; readonly ctx?: AlsContext }) => Promise<void> {
  return async ({ abortSignal, ctx }) => {
    await input.prewarm({
      abortSignal,
      getSandbox: async () => {
        if (abortSignal.aborted) return;
        await ctx?.get(SandboxKey)?.open();
      },
      getToken: createPrewarmTokenResolver({ ctx, scope: input.scope }),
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
