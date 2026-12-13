import {
  ANONYMOUS_PRINCIPAL,
  principalOf,
  type PrincipalAuth,
  type TurnPrincipalPolicy,
} from "#kernel/principal.js";

const EVENT_CHANNEL_KINDS: ReadonlySet<string> = new Set(["channel-subscriptions", "mcp-events"]);

export interface SteeringTurn {
  readonly callerCallId: string | undefined;
  readonly principal: string;
}

export interface SteeringOptions {
  readonly heldOnPersonSequences?: ReadonlySet<number>;
  readonly heldSince?: number;
  readonly paused?: boolean;
}

export interface AdmissionDelivery {
  readonly auth?: PrincipalAuth | null;
  readonly caller?: { readonly callId: string };
  readonly deliveryMetadata?: readonly { readonly channelKind: string }[];
  readonly payloads: readonly { readonly answers?: unknown; readonly message?: unknown }[];
  readonly principalPolicy?: TurnPrincipalPolicy;
  readonly reply?: true;
  readonly turnPolicy?: "steer" | "queue";
}

export function isEventChannelKind(channelKind: string): boolean {
  return EVENT_CHANNEL_KINDS.has(channelKind);
}

export function isSteeringDelivery(
  delivery: AdmissionDelivery,
  turn: SteeringTurn,
  options?: { readonly heldOnPerson?: boolean; readonly paused?: boolean },
): boolean {
  if (delivery.deliveryMetadata?.some(({ channelKind }) => isEventChannelKind(channelKind))) {
    return false;
  }
  if (delivery.reply === true) return false;
  const paused = options?.paused === true || options?.heldOnPerson === true;
  const joinsAnotherTurn =
    delivery.principalPolicy === "retain" &&
    delivery.auth != null &&
    principalOf(delivery.auth) !== ANONYMOUS_PRINCIPAL;
  return (
    (options?.heldOnPerson === true || (delivery.turnPolicy ?? "steer") === "steer") &&
    (delivery.caller === undefined || delivery.caller.callId === turn.callerCallId) &&
    (delivery.auth === undefined ||
      principalOf(delivery.auth) === turn.principal ||
      (!paused && joinsAnotherTurn))
  );
}

export function activeStepAdmission(
  entry: Pick<AdmissionDelivery, "auth" | "principalPolicy" | "turnPolicy"> & {
    readonly answers?: readonly { readonly interactionId: string }[];
    readonly authorizationCallbacks?: readonly unknown[];
    readonly clientContext?: readonly unknown[];
    readonly context?: readonly unknown[];
    readonly deliveries?: readonly {
      readonly deliveryId?: string;
      readonly parts?: readonly unknown[];
      readonly source?: {
        readonly channel?: string;
        readonly control?: string;
        readonly callback?: string;
      };
    }[];
    readonly history?: readonly unknown[];
    readonly message?: unknown;
    readonly outputSchema?: unknown;
    readonly runtimeActionResults?: readonly unknown[];
  },
  turnAuth: PrincipalAuth | null | undefined,
  open: readonly { readonly interactionId: string }[],
  clientContext: readonly string[] | undefined,
): "steer" | "answer" | "queue" {
  const { auth, principalPolicy, turnPolicy, answers } = entry;
  const deliveryMetadata: { readonly channelKind: string }[] = [];
  for (const delivery of entry.deliveries ?? []) {
    const channel = delivery.source?.channel;
    if (channel !== undefined) deliveryMetadata.push({ channelKind: channel });
  }
  if (
    isSteeringDelivery(
      {
        auth,
        principalPolicy,
        turnPolicy,
        payloads: [],
        ...(deliveryMetadata.length > 0 && { deliveryMetadata }),
      },
      { callerCallId: undefined, principal: principalOf(turnAuth) },
      { heldOnPerson: open.length > 0, paused: open.length > 0 },
    )
  )
    return "steer";
  if (
    entry.message !== undefined ||
    entry.context?.length ||
    entry.history?.length ||
    entry.clientContext?.length ||
    clientContext?.length
  )
    return "queue";
  if (entry.runtimeActionResults?.length || entry.authorizationCallbacks?.length) return "answer";
  if (!answers?.length) return "queue";
  return entry.outputSchema === undefined ||
    answers.some((answer) => open.some((request) => request.interactionId === answer.interactionId))
    ? "answer"
    : "queue";
}

export function isSteeringMessage(
  delivery: AdmissionDelivery,
  turn: SteeringTurn,
  options?: { readonly paused?: boolean },
): boolean {
  return (
    isSteeringDelivery(delivery, turn, options) &&
    delivery.payloads.some(
      (payload) => payload.message !== undefined && payload.answers === undefined,
    )
  );
}

export function canCoalesceFollowup(
  firstPrincipal: string,
  activeCallId: string | undefined,
  next: Pick<AdmissionDelivery, "auth" | "caller" | "reply">,
): boolean {
  if (firstPrincipal === ANONYMOUS_PRINCIPAL) return false;
  if (next.reply === true) return false;
  if (principalOf(next.auth) !== firstPrincipal) return false;
  return (
    activeCallId === undefined || next.caller === undefined || next.caller.callId === activeCallId
  );
}

export function cancelsRunningTurn(
  event: { readonly kind: string; readonly turnId?: string | null },
  state: { readonly control: boolean; readonly expectedTurnId: string },
): boolean {
  if (event.kind === "reset" || event.kind === "session-failure") return true;
  if (state.control) return false;
  if (event.kind === "clear") return true;
  if (event.kind !== "cancel") return false;
  return event.turnId == null || event.turnId === state.expectedTurnId;
}

export type StaleAnswerDisposition =
  | { readonly action: "convert_to_message" }
  | { readonly action: "ignore"; readonly ignoredDeliveryIds: readonly string[] };

export function classifyRepeatedStaleAnswers(input: {
  readonly awaitingPerson: boolean;
  readonly currentDeliveryIds: readonly (string | undefined)[];
  readonly deliveries?: readonly {
    readonly deliveryId: string;
    readonly hasHistory: boolean;
    readonly hasParts: boolean;
  }[];
  readonly hasMessage: boolean;
  readonly staleAnswers: readonly {
    readonly deliveryId?: string;
    readonly previouslyAnswered: boolean;
  }[];
}): StaleAnswerDisposition {
  const repeatsOnly =
    !input.hasMessage && input.staleAnswers.every((answer) => answer.previouslyAnswered);
  if (!input.awaitingPerson || !repeatsOnly) return { action: "convert_to_message" };
  const keptDeliveryIds = new Set(input.currentDeliveryIds);
  const droppedDeliveryIds = new Set(input.staleAnswers.map((answer) => answer.deliveryId));
  const ignoredDeliveryIds = (input.deliveries ?? [])
    .filter(
      (delivery) =>
        droppedDeliveryIds.has(delivery.deliveryId) &&
        !keptDeliveryIds.has(delivery.deliveryId) &&
        !delivery.hasParts &&
        !delivery.hasHistory,
    )
    .map(({ deliveryId }) => deliveryId);
  return { action: "ignore", ignoredDeliveryIds };
}

export function isSessionLimitContinuationRequestId(requestId: string): boolean {
  return (
    /:limit:(?:usage|input|output):\d+$/u.test(requestId) ||
    /:limit:token-cost:\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(requestId)
  );
}
