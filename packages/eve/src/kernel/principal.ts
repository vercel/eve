export const ANONYMOUS_PRINCIPAL = "anonymous";

export interface PrincipalAuth {
  readonly attributes?: Readonly<Record<string, string | readonly string[]>>;
  readonly authenticator: string;
  readonly issuer?: string;
  readonly principalId: string;
  readonly principalType: string;
  readonly subject?: string;
}

export type TurnPrincipalPolicy = "match" | "retain";

export function principalOf(auth: PrincipalAuth | null | undefined): string {
  if (auth === null || auth === undefined || auth.principalType === "anonymous") {
    return ANONYMOUS_PRINCIPAL;
  }
  return JSON.stringify([
    auth.authenticator,
    auth.issuer ?? null,
    auth.principalType,
    auth.principalId,
  ]);
}

function attributeValueEquals(
  a: string | readonly string[] | undefined,
  b: string | readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

function authAttributesEqual(
  a: PrincipalAuth["attributes"],
  b: PrincipalAuth["attributes"],
  ignore?: ReadonlySet<string>,
): boolean {
  const compared = (attrs: NonNullable<PrincipalAuth["attributes"]>, key: string) =>
    attrs[key] !== undefined && !ignore?.has(key);
  const keysA = a ? Object.keys(a).filter((key) => compared(a, key)) : [];
  const keysB = b ? Object.keys(b).filter((key) => compared(b, key)) : [];
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.hasOwn(b!, key) && attributeValueEquals(a![key], b![key]));
}

export function sameAuthContext(
  a: PrincipalAuth | null | undefined,
  b: PrincipalAuth | null | undefined,
  preserveAttributes?: readonly string[],
): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (principalOf(a) !== principalOf(b)) return false;
  if ((a.subject ?? undefined) !== (b.subject ?? undefined)) return false;
  if (!preserveAttributes?.length || principalOf(a) === ANONYMOUS_PRINCIPAL) {
    return authAttributesEqual(a.attributes, b.attributes);
  }
  // Preserved keys are per-event metadata (e.g. Slack's action_token): a
  // differing or omitted value must not split one principal's batch.
  const ignore = new Set(
    preserveAttributes.filter((key) => key !== "__proto__" && key !== "eve:forwarded-by"),
  );
  return authAttributesEqual(a.attributes, b.attributes, ignore);
}

export function continueTurnAuth<
  T extends PrincipalAuth | null | undefined,
  U extends PrincipalAuth | null | undefined = T,
>(
  turnAuth: T,
  auth: U | undefined,
  policy?: TurnPrincipalPolicy,
  preserveAttributes?: readonly string[],
): T | U {
  if (auth === undefined) return turnAuth;
  const incoming = principalOf(auth);
  if (incoming !== principalOf(turnAuth)) {
    if (policy === "retain" && auth !== null && incoming !== ANONYMOUS_PRINCIPAL) {
      return turnAuth;
    }
    throw new Error(
      "A message from another principal cannot join a running turn. Gate it with isSteeringDelivery so it waits for the turn to end.",
    );
  }
  const prev = turnAuth?.attributes;
  if (!prev || !auth || incoming === ANONYMOUS_PRINCIPAL || !preserveAttributes?.length) {
    return auth;
  }
  const next = auth.attributes;
  let preserved: Record<string, string | readonly string[]> | undefined;
  for (const key of preserveAttributes) {
    if (key === "__proto__" || key === "eve:forwarded-by" || !Object.hasOwn(prev, key)) continue;
    const value = prev[key];
    if (value === undefined || (next && Object.hasOwn(next, key))) continue;
    (preserved ??= { ...next })[key] = value;
  }
  return preserved ? { ...auth, attributes: preserved } : auth;
}

export function steeredByAfter<A extends PrincipalAuth, S extends PrincipalAuth = A>(
  steeredBy: readonly A[],
  caller: PrincipalAuth | null | undefined,
  sender: S | null | undefined,
): readonly (A | S)[] {
  if (sender === undefined || sender === null || principalOf(sender) === ANONYMOUS_PRINCIPAL) {
    return steeredBy;
  }
  if (principalOf(sender) === principalOf(caller)) return [];
  return steeredBy.some((person) => principalOf(person) === principalOf(sender))
    ? steeredBy
    : [...steeredBy, sender];
}

export interface TurnPrincipalContext<A extends PrincipalAuth> {
  readonly deliveryAuth: A | null | undefined;
  readonly deliverySteeredBy: readonly A[] | undefined;
  readonly hasDelivery: boolean;
  readonly preserveAuthAttributes?: readonly string[];
  readonly principalPolicy: TurnPrincipalPolicy | undefined;
  readonly previousAuth: A | null | undefined;
  readonly previousSteeredBy: readonly A[] | undefined;
  readonly sessionStarted: boolean;
  readonly startedBetweenTurns: boolean;
}

export function resolvePreDeliverPrincipal<A extends PrincipalAuth>(
  input: TurnPrincipalContext<A> & {
    readonly hasMessagePayload: boolean;
    readonly hasOpenApproval: boolean;
  },
) {
  const sameAsPrevious = principalOf(input.deliveryAuth) === principalOf(input.previousAuth);
  const deferCallerSteeredClear =
    input.hasOpenApproval &&
    input.hasMessagePayload &&
    (input.previousSteeredBy?.length ?? 0) > 0 &&
    input.deliverySteeredBy === undefined &&
    input.deliveryAuth != null &&
    principalOf(input.deliveryAuth) !== ANONYMOUS_PRINCIPAL &&
    sameAsPrevious;

  let turnAuth = input.previousAuth;
  let setInitiator: A | null | undefined;
  if (input.deliveryAuth !== undefined) {
    if (input.startedBetweenTurns) {
      turnAuth = input.deliveryAuth ?? null;
      setInitiator = input.deliveryAuth ?? null;
    } else if (input.hasMessagePayload && sameAsPrevious) {
      turnAuth =
        continueTurnAuth(
          input.previousAuth,
          input.deliveryAuth,
          undefined,
          input.preserveAuthAttributes,
        ) ?? null;
    }
  }

  let steeredBy: readonly A[] | undefined =
    input.startedBetweenTurns && input.sessionStarted ? [] : input.previousSteeredBy;
  if (input.hasDelivery && input.hasMessagePayload) {
    if (input.deliverySteeredBy !== undefined) steeredBy = input.deliverySteeredBy;
    else if (
      !input.startedBetweenTurns &&
      !deferCallerSteeredClear &&
      (input.principalPolicy === "retain" || (input.deliveryAuth !== undefined && sameAsPrevious))
    ) {
      steeredBy = steeredByAfter(
        input.previousSteeredBy ?? [],
        input.previousAuth,
        input.deliveryAuth,
      );
    }
  }

  return { deferCallerSteeredClear, setInitiator, steeredBy, turnAuth };
}

export function resolvePostDeliverPrincipal<A extends PrincipalAuth>(
  input: TurnPrincipalContext<A> & {
    readonly currentAuth: A | null | undefined;
    readonly deferCallerSteeredClear: boolean;
    readonly hadInitiator: boolean;
    readonly hasAnswers: boolean;
    readonly ignoredActiveDelivery: boolean;
    readonly resolvedHasMessage: boolean;
  },
) {
  const clearInitiator = input.hasAnswers && !input.hadInitiator;
  const turnAuth =
    input.hasAnswers || input.ignoredActiveDelivery
      ? input.previousAuth
      : input.hasDelivery && !input.startedBetweenTurns
        ? input.resolvedHasMessage
          ? continueTurnAuth(
              input.previousAuth,
              input.deliveryAuth,
              input.principalPolicy,
              input.preserveAuthAttributes,
            )
          : input.previousAuth
        : input.currentAuth;

  const isSteerMessage =
    input.hasDelivery &&
    !input.hasAnswers &&
    !input.ignoredActiveDelivery &&
    input.resolvedHasMessage;
  const shouldDeferCallerClear = input.deferCallerSteeredClear && isSteerMessage;

  let steeredBy: readonly A[] | undefined =
    input.startedBetweenTurns && input.sessionStarted ? [] : input.previousSteeredBy;
  if (isSteerMessage) {
    if (input.deliverySteeredBy !== undefined) steeredBy = input.deliverySteeredBy;
    else if (!input.startedBetweenTurns && !shouldDeferCallerClear) {
      steeredBy = steeredByAfter(input.previousSteeredBy ?? [], turnAuth, input.deliveryAuth);
    }
  } else if (!input.startedBetweenTurns) {
    steeredBy = input.previousSteeredBy ?? [];
  }

  return { clearInitiator, shouldDeferCallerClear, steeredBy, turnAuth };
}
