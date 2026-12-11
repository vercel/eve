import { createHash } from "node:crypto";

import { isTurnSteered } from "#context/turn-authority.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ToolAuthOptions, ToolAuthProvider } from "#tools/definition.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";
import {
  assertAuthKey,
  normalizeAuthorizationSpec,
  sanitizeScopeSegment,
} from "#shared/validate-authorization.js";
import {
  createAuthorizationExecution,
  resolveScopedToken,
  type ScopedAuthorization,
} from "#connections/runtime/scoped-authorization.js";
import { hasPendingAuthorizationResult } from "#execution/hitl/authorization-attempts.js";
import { holdCallerIdentity, withModelCall } from "#connections/runtime/identity-hold.js";

export function createAuthorizationContext(input: {
  readonly scope: string;
  readonly boundResponder?: SessionAuthContext;
  readonly completeAuthorization?: (scoped: ScopedAuthorization) => Promise<boolean>;
}) {
  const execution = createAuthorizationExecution(input);
  const inlineAuthState: InlineAuthState = {};
  const resolve = (provider: ToolAuthProvider, options?: ToolAuthOptions) =>
    buildInlineScopedAuthorization({ ...input, inlineAuthState, provider, options });
  const hold = (scoped: ScopedAuthorization): void => {
    if (input.boundResponder === undefined && scoped.authorization.principalType === "user") {
      holdCallerIdentity(scoped.scope, undefined, `tool "${input.scope}"`);
    }
  };
  return {
    async getToken(provider?: ToolAuthProvider, options?: ToolAuthOptions): Promise<TokenResult> {
      if (provider === undefined) throw missingProviderError("ctx.getToken");
      const scoped = resolve(provider, options);
      hold(scoped);
      return await execution.getToken(scoped);
    },
    async getResponderToken(
      responder: SessionAuthContext,
      provider: ToolAuthProvider,
      options?: ToolAuthOptions,
    ): Promise<TokenResult> {
      return await execution.getResponderToken({
        ...resolve(provider, options),
        boundResponder: responder,
      });
    },
    requireAuth(provider?: ToolAuthProvider, options?: ToolAuthOptions): never {
      if (provider === undefined) throw missingProviderError("ctx.requireAuth");
      const scoped = resolve(provider, options);
      hold(scoped);
      return execution.requireAuth(scoped);
    },
    run: execution.run,
  };
}

export function createPrewarmTokenResolver(input: { readonly scope: string }) {
  const inlineAuthState: InlineAuthState = {};
  return async (provider?: ToolAuthProvider, options?: ToolAuthOptions): Promise<void> => {
    if (provider === undefined) return;
    const scoped = buildInlineScopedAuthorization({
      inlineAuthState,
      options,
      provider,
      scope: input.scope,
    });
    if (hasPendingAuthorizationResult(scoped.scope, scoped.instanceId)) return;
    if (scoped.authorization.principalType === "user" && isTurnSteered()) {
      return;
    }
    await withModelCall(() => resolveScopedToken(scoped));
  };
}

function buildInlineScopedAuthorization(input: {
  readonly boundResponder?: SessionAuthContext;
  readonly scope: string;
  readonly provider: ToolAuthProvider;
  readonly options?: ToolAuthOptions;
  readonly inlineAuthState: InlineAuthState;
}): ScopedAuthorization {
  const authorization = normalizeInlineProvider(input.provider, input.options);
  const connection = input.options?.connection ?? { url: "" };
  const scope =
    input.options?.authKey === undefined
      ? deriveInlineScope({
          authorization,
          inlineAuthState: input.inlineAuthState,
          provider: input.provider,
          scope: input.scope,
        })
      : assertAuthKey(input.options.authKey, 'ctx.getToken: The "options.authKey" field');
  return {
    authorization,
    boundResponder: input.boundResponder,
    connection,
    scope: connection.url === "" ? scope : `${scope}__${resourceDigest(connection.url)}`,
    ...(authorization.vercelConnect !== undefined && { tokenCacheIdentity: input.provider }),
  };
}

function resourceDigest(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

function normalizeInlineProvider(
  provider: ToolAuthProvider,
  options: ToolAuthOptions | undefined,
): AuthorizationDefinition {
  const authorization = normalizeAuthorizationSpec(provider, "ctx.getToken:", "provider");
  if (options?.displayName === undefined) {
    return authorization;
  }
  if (options.displayName.length === 0) {
    throw new Error(`ctx.getToken: The "options.displayName" field must be a non-empty string.`);
  }
  return { ...authorization, displayName: options.displayName };
}

function deriveInlineScope(input: {
  readonly scope: string;
  readonly authorization: AuthorizationDefinition;
  readonly provider: ToolAuthProvider;
  readonly inlineAuthState: InlineAuthState;
}): string {
  const connector = input.authorization.vercelConnect?.connector;
  if (connector !== undefined) {
    return `${input.scope}__${sanitizeScopeSegment(connector)}`;
  }

  if (input.inlineAuthState.anonymousProvider === undefined) {
    input.inlineAuthState.anonymousProvider = input.provider;
  } else if (input.inlineAuthState.anonymousProvider !== input.provider) {
    throw new Error(
      `ctx.getToken: Multiple inline auth providers without provider metadata need explicit auth keys. ` +
        `Pass options.authKey for each provider, for example ` +
        `ctx.getToken(auth, { authKey: "github" }).`,
    );
  }

  return `${input.scope}__inline_auth`;
}

interface InlineAuthState {
  anonymousProvider?: ToolAuthProvider;
}

function missingProviderError(method: "ctx.getToken" | "ctx.requireAuth"): Error {
  return new Error(
    `${method}: Pass an auth provider, for example ${method}(connect("github/myagent")).`,
  );
}
