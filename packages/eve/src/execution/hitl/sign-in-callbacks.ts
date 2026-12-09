import { authHookToken, CallbackBaseUrlKey } from "#harness/authorization-attempts.js";
import { vercelConnectCallbackUrl } from "#shared/authorization-callback-url.js";
import type { SessionStore } from "#execution/step-session.js";
import { parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import type { ModelMessage } from "ai";
import type { Transition } from "#harness/session-machine/commit.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SignInChallenge } from "#protocol/session-events/families/interaction.js";
import {
  SIGN_IN_DECLINED,
  samePrincipal,
  sameSignIn,
  type SignInIdentity,
  type SignInWaiter,
} from "#harness/hitl/sign-ins.js";
import { activeTurnIdOf, type SessionProjection } from "#protocol/session-projection.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import type { InteractionOpenedData } from "#protocol/session-events/families/interaction.js";

export interface OwnCallbacks {
  readonly origin: string;
  readonly sessionId: string;
}

export function ownCallbacks(sessionId: string, callbackBaseUrl: string): OwnCallbacks {
  return { origin: new URL(vercelConnectCallbackUrl(callbackBaseUrl)).origin, sessionId };
}

export interface SignInCallback {
  readonly name: string;
  readonly attemptId: string;
  readonly token: string;
}

export function localSignInCallback(
  row: Pick<InteractionRow, "origin" | "request">,
  own: OwnCallbacks,
): SignInCallback | undefined {
  const callbackUrl = row.request.signIn?.callbackUrl;
  if (callbackUrl === undefined || !URL.canParse(callbackUrl)) return undefined;
  const url = new URL(callbackUrl);
  if (url.origin !== own.origin) return undefined;
  const callback = parseEveConnectionCallbackRoutePath(url.pathname);
  const asker = row.origin?.sessionId ?? own.sessionId;
  return callback?.token === authHookToken(asker) ? callback : undefined;
}

export function callsBackFor(own: OwnCallbacks): CallsBack {
  return (row) => localSignInCallback(row, own) !== undefined;
}

export type ResumeSignIn = (token: string, payload: AuthorizationCallbackPayload) => Promise<void>;

export const ResumeSignInKey = new ContextKey<ResumeSignIn>("eve.resumeSignIn");

function stepCallbacks(ctx: ContextReader, sessionId: string): OwnCallbacks | undefined {
  const baseUrl = ctx.get(CallbackBaseUrlKey);
  return baseUrl === undefined ? undefined : ownCallbacks(sessionId, baseUrl);
}

export function stepSignInWaiter(ctx: ContextReader, sessionId: string): SignInWaiter | undefined {
  const own = stepCallbacks(ctx, sessionId);
  if (own === undefined) return undefined;
  const callsBack = callsBackFor(own);
  return (view, data, closing) => waitingSignIn(view, data, callsBack, closing);
}

export async function applyEndingSignIns(
  ctx: ContextReader,
  store: Pick<SessionStore, "apply" | "session" | "view">,
  change: Transition,
  messages?: readonly ModelMessage[],
): Promise<void> {
  const own = stepCallbacks(ctx, store.session().sessionId);
  if (own !== undefined) {
    const tables = store.view().projection.view;
    const ended = change.events.flatMap((event) => {
      if (event.type !== "interaction.settled") return [];
      const { interactionId, outcome, reason } = event.data;
      if (outcome === "accepted" || outcome === "declined") return [];
      return signInsEnded(tables, { interactionId, reason: reason ?? outcome }, own);
    });
    if (ended.length > 0) await settleSignIns(ctx.require(ResumeSignInKey), ended);
  }
  await store.apply(change, messages);
}

export interface AnsweredSignIn {
  readonly callback: SignInCallback;
  readonly params: Readonly<Record<string, string>>;
}

export interface SignInEnding {
  readonly interactionId: string;
  readonly reason: string;
}

export function signInsEnded(
  tables: SessionView,
  ending: SignInEnding,
  own: OwnCallbacks,
): readonly AnsweredSignIn[] {
  return Object.values(tables.interactions).flatMap((row) => {
    if (row.status !== "open" || row.request.signIn?.waitsOn !== ending.interactionId) return [];
    const callback = localSignInCallback(row, own);
    return callback === undefined ? [] : [{ callback, params: { error: ending.reason } }];
  });
}

export async function settleSignIns(
  resume: ResumeSignIn,
  answered: readonly AnsweredSignIn[],
): Promise<void> {
  await Promise.all(
    answered.map(({ callback, params }) =>
      resume(callback.token, {
        kind: "authorization-callback",
        payloads: [
          {
            authorizationCallback: {
              attemptId: callback.attemptId,
              callback: { method: "GET", params },
              connectionName: callback.name,
            },
          },
        ],
      }),
    ),
  );
}

export interface SignInAnswer {
  readonly interactionId: string;
  readonly signIn: SignInChallenge;
  readonly outcome: "accepted" | "declined";
}

export function signInsAnswered(
  tables: SessionView,
  answer: SignInAnswer,
  own: OwnCallbacks,
): readonly AnsweredSignIn[] {
  const params: AnsweredSignIn["params"] =
    answer.outcome === "declined" ? { error: SIGN_IN_DECLINED } : {};
  return Object.values(tables.interactions).flatMap((row) => {
    if (
      row.interactionId === answer.interactionId ||
      row.status !== "open" ||
      "responseId" in row.subject ||
      row.request.signIn === undefined ||
      !sameRelayedSignIn(row.request.signIn, answer.signIn)
    )
      return [];
    const callback = localSignInCallback(row, own);
    return callback === undefined ? [] : [{ callback, params }];
  });
}

export function terminalSignInFailure(
  projection: SessionProjection,
  challenge: SignInIdentity,
): InteractionRow | undefined {
  const turnId = activeTurnIdOf(projection);
  if (turnId === undefined) return undefined;
  const view = projection.view;
  return Object.values(view.interactions).find((row) => {
    const signIn = row.request.signIn;
    if (signIn === undefined) return false;
    return (
      interactionOwner(view, row).turnId === turnId &&
      rulesOutReasking(row) &&
      sameSignIn(
        {
          candidateId: "responseId" in row.subject ? row.subject.responseId : undefined,
          grant: signIn.grant,
          name: signIn.name,
          principal: signIn.principal,
        },
        challenge,
      )
    );
  });
}

function rulesOutReasking(row: InteractionRow): boolean {
  const { outcome } = row;
  switch (outcome) {
    case undefined:
    case "accepted":
    case "invalid":
      return false;
    case "failed":
      return row.response?.retryable === false;
    case "declined":
    case "withdrawn":
    case "interrupted":
    case "abandoned":
    case "expired":
      return true;
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

export function sameRelayedSignIn(left: SignInChallenge, right: SignInChallenge): boolean {
  return (
    left.grant !== undefined &&
    left.grant === right.grant &&
    samePrincipal(left.principal, right.principal) &&
    callbackOrigin(left.callbackUrl) !== undefined &&
    callbackOrigin(left.callbackUrl) === callbackOrigin(right.callbackUrl)
  );
}

export function waitingSignIn(
  view: SessionView,
  data: InteractionOpenedData,
  callsBack: CallsBack | undefined,
  closing: ReadonlySet<string> = new Set(),
): InteractionOpenedData {
  const signIn = data.request.signIn;
  if (
    signIn === undefined ||
    signIn.waitsOn !== undefined ||
    "responseId" in data.subject ||
    callsBack === undefined ||
    !callsBack(data)
  )
    return data;
  const shown = Object.values(view.interactions).find(
    (row) =>
      row.status === "open" &&
      !closing.has(row.interactionId) &&
      !("responseId" in row.subject) &&
      row.request.signIn !== undefined &&
      row.request.signIn.waitsOn === undefined &&
      sameRelayedSignIn(row.request.signIn, signIn),
  );
  return shown === undefined
    ? data
    : {
        ...data,
        request: { ...data.request, signIn: { ...signIn, waitsOn: shown.interactionId } },
      };
}

export type CallsBack = (row: Pick<InteractionRow, "origin" | "request">) => boolean;

function callbackOrigin(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  return new URL(url).origin;
}
