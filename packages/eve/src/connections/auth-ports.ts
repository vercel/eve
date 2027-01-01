import { handleAuthorizationError } from "#connections/runtime/scoped-authorization.js";
import type { ContextContainer } from "#context/container.js";
import type {
  AuthorizationCallbacksResult,
  AuthorizationPort,
  ModelCredentialsPort,
} from "#context/core-host.js";
import { matchAuthorizationCallbacks } from "#execution/authorization-callback-match.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { settleEndingSignIns, stepSignInWaiter } from "#execution/hitl/sign-in-callbacks.js";
import { credentialedModel } from "#execution/model-port/call/credential.js";
import {
  credentialFailureMessage,
  prepareModelSignIn,
} from "#execution/model-port/call/credential-failure.js";
import { buildApprovalResponseAuth } from "#execution/tool-auth.js";
import {
  mergePendingAuthorizationResults,
  PendingAuthorizationResultKey,
} from "#harness/authorization.js";
import { readHitlState } from "#harness/hitl/index.js";
import { SIGN_IN_DECLINED } from "#harness/hitl/sign-ins.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { currentProjection, projectionFor } from "#harness/session-machine/current.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SessionStateMap,
  SignInCompletions,
} from "#harness/types.js";
import { createAuthorizationContext } from "#connections/authorization-context.js";

export interface EveAuthPortsOptions {
  readonly callbackBaseUrl?: string;
}

export interface EveAuthPorts {
  readonly auth: {
    readonly authorization: AuthorizationPort;
    readonly modelCredentials: ModelCredentialsPort;
  };
}

export function dropClosedSignInResults(ctx: ContextContainer, state?: SessionStateMap): void {
  const results = ctx.get(PendingAuthorizationResultKey);
  if (results === undefined) return;
  const projection = state === undefined ? currentProjection(ctx) : projectionFor(ctx, state);
  const { interactions } = projection.view;
  const open = results.filter((result) => {
    if (result.attemptId === undefined || result.attemptId.length === 0) return false;
    const row = interactions[signInInteractionId(result)];
    return (
      row?.status === "open" &&
      row.request.kind === "sign-in" &&
      (row.request.signIn?.name === undefined || row.request.signIn.name === result.name)
    );
  });
  if (open.length === results.length && open.length > 0) return;
  ctx.delete(PendingAuthorizationResultKey);
  if (open.length > 0) ctx.set(PendingAuthorizationResultKey, open);
}

export function consumeAuthorizationCallbacks(input: {
  readonly ctx: ContextContainer;
  readonly input: HarnessStepInput | undefined;
  readonly session: HarnessSession;
}): AuthorizationCallbacksResult {
  const { ctx } = input;
  let session = input.session;
  let stepInput = input.input;
  let signInCompletions: SignInCompletions | undefined;
  dropClosedSignInResults(ctx, session.state);
  if (
    stepInput?.authorizationCallbacks !== undefined &&
    stepInput.authorizationCallbacks.length > 0
  ) {
    const { signIns } = readHitlState(session.state);
    if (signIns.length > 0) {
      const { matches } = matchAuthorizationCallbacks(
        signIns,
        stepInput.authorizationCallbacks.map((cb) => ({ authorizationCallback: cb })),
      );
      if (matches.length > 0) {
        ctx.set(
          PendingAuthorizationResultKey,
          mergePendingAuthorizationResults(
            ctx.get(PendingAuthorizationResultKey),
            matches.map((match) => match.result),
          ),
        );
        const transition = matchSignIns(sessionView(currentProjection(ctx), session.state), {
          attemptIds: matches.map((match) => match.result.attemptId),
        });
        session = saveTransition(session, transition);
        signInCompletions = {
          challenges: matches.map((match) => match.challenge),
          declined: new Set(
            matches.flatMap(({ result }) =>
              result.callback.params.error === SIGN_IN_DECLINED ? [result.attemptId] : [],
            ),
          ),
          deferred: new Set(
            matches.flatMap(({ result }) =>
              result.callback.params.error !== SIGN_IN_DECLINED &&
              (result.source === "external" || result.callback.params.error !== undefined)
                ? [result.attemptId]
                : [],
            ),
          ),
        };
      }
    }
    const hasOtherContent =
      stepInput.message !== undefined ||
      (stepInput.answers !== undefined && stepInput.answers.length > 0) ||
      (stepInput.runtimeActionResults !== undefined && stepInput.runtimeActionResults.length > 0) ||
      stepInput.delegatedUsage !== undefined;
    if (!hasOtherContent) {
      stepInput = undefined;
    } else {
      const { authorizationCallbacks: _consumed, ...rest } = stepInput;
      stepInput = rest;
    }
  }
  return {
    cleanup: () => dropClosedSignInResults(ctx),
    session,
    ...(signInCompletions !== undefined && { signInCompletions }),
    stepInput,
  };
}

export function createEveAuthPorts(options: EveAuthPortsOptions = {}): EveAuthPorts {
  const baseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "");
  const configuredBaseUrl = baseUrl && baseUrl.length > 0 ? baseUrl : undefined;
  return {
    auth: {
      authorization: {
        buildApprovalResponseAuth,
        consumeCallbacks(step) {
          if (configuredBaseUrl !== undefined) {
            step.ctx.setVirtualContext(CallbackBaseUrlKey, configuredBaseUrl);
          }
          return consumeAuthorizationCallbacks(step);
        },
        createToolAuth({ responder, scope }) {
          const auth = createAuthorizationContext({ scope });
          return {
            ...(responder !== undefined && {
              approval: {
                responder: {
                  ...responder,
                  getToken: (provider, opts) => auth.getResponderToken(responder, provider, opts),
                },
              },
            }),
            getToken: auth.getToken,
            requireAuth: auth.requireAuth,
            run: auth.run,
          };
        },
        handleAuthorizationError,
        settleEndingSignIns,
        stepSignInWaiter,
      },
      modelCredentials: {
        credentialedModel: (resolved) => credentialedModel(resolved as never),
        credentialFailureMessage,
        prepareModelSignIn,
      },
    },
  };
}
