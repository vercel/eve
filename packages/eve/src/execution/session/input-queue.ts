import type { DeliverHookPayload, DeliverPayload, SessionAuthContext } from "#channel/types.js";
import { DELIVERY_IDEMPOTENCY_WINDOW } from "#channel/delivery-idempotency.js";
import { coalesceDeliveries } from "#execution/session/delivery-batches.js";
import {
  withoutHandoffPortal,
  type HandoffPortalHookHandle,
} from "#execution/session/entry-input.js";
import {
  canCoalesceFollowup,
  canCoalesceSteering,
  isSteeringDelivery,
  isSteeringMessage,
  type SteeringOptions,
  type SteeringTurn,
} from "#kernel/admission.js";

export { isSteeringDelivery, isSteeringMessage, type SteeringOptions, type SteeringTurn };

export type SessionControl = "clear" | "compact" | "expired" | "reset";

export interface ControlOrigin {
  readonly deliveryId: string;
  readonly auth?: SessionAuthContext | null;
}

export interface DeliveryAdmission {
  readonly delivery: DeliverHookPayload;
  readonly sequence: number;
}

interface QueuedDelivery extends DeliveryAdmission {
  readonly context?: string;
  readonly kind: "delivery";
}

interface QueuedControl {
  readonly control: SessionControl;
  readonly kind: "control";
  readonly sequence: number;
  readonly origin?: ControlOrigin;
}

interface QueuedAuthorization {
  readonly attemptId: string;
  readonly kind: "authorization";
  readonly payload: DeliverPayload;
  readonly sequence: number;
}

type QueuedSessionInput = QueuedDelivery | QueuedControl | QueuedAuthorization;

export interface TurnSelection {
  readonly context?: readonly string[];
  readonly delivery: DeliverHookPayload;
  readonly handoffEligible: boolean;
  readonly kind: "turn";
  readonly sequences: readonly number[];
}

export type SessionInputSelection =
  | TurnSelection
  | { readonly control: SessionControl; readonly kind: "control"; readonly origin?: ControlOrigin };

export class SessionInputQueue {
  private readonly entries: QueuedSessionInput[] = [];
  private readonly admittedKeys: Set<string>;
  private readonly unusedPortals: HandoffPortalHookHandle[] = [];
  private nextSequence = 0;
  private prewarmDeploymentId: string | undefined;

  recordUnusedPortal(portal: HandoffPortalHookHandle): void {
    this.unusedPortals.push(portal);
  }

  takeUnusedPortals(): HandoffPortalHookHandle[] {
    return this.unusedPortals.splice(0);
  }

  drainAllUnusedPortals(): HandoffPortalHookHandle[] {
    const portals = this.unusedPortals.splice(0);
    for (const entry of this.entries) {
      if (entry.kind === "delivery" && entry.delivery.handoffPortal !== undefined) {
        portals.push(entry.delivery.handoffPortal.hook);
      }
    }
    return portals;
  }

  prepareOnDeployment(deploymentId: string): void {
    this.prewarmDeploymentId = deploymentId;
  }
  takePrewarmDeployment(): string | undefined {
    const target = this.prewarmDeploymentId;
    this.prewarmDeploymentId = undefined;
    return target;
  }

  constructor(admittedDeliveryKeys: readonly string[]) {
    this.admittedKeys = new Set(admittedDeliveryKeys);
  }

  get admittedDeliveryKeys(): readonly string[] {
    return [...this.admittedKeys];
  }

  isDuplicate(delivery: DeliverHookPayload): boolean {
    return delivery.idempotencyKey !== undefined && this.admittedKeys.has(delivery.idempotencyKey);
  }

  get pendingCount(): number {
    return this.entries.length;
  }

  get nextAdmission(): number {
    return this.nextSequence;
  }

  enqueueDelivery(delivery: DeliverHookPayload): DeliveryAdmission | undefined {
    if (this.isDuplicate(delivery)) return undefined;
    if (delivery.idempotencyKey !== undefined) {
      this.admittedKeys.add(delivery.idempotencyKey);
      if (this.admittedKeys.size > DELIVERY_IDEMPOTENCY_WINDOW) {
        this.admittedKeys.delete(this.admittedKeys.values().next().value!);
      }
    }
    this.prewarmDeploymentId = undefined;
    const admission = { delivery, sequence: this.nextSequence++ };
    this.entries.push({ ...admission, kind: "delivery" });
    return admission;
  }

  enqueueControl(control: SessionControl, origin?: ControlOrigin): void {
    const entry: { -readonly [K in keyof QueuedControl]: QueuedControl[K] } = {
      control,
      kind: "control",
      sequence: this.nextSequence++,
    };
    if (origin !== undefined) entry.origin = origin;
    this.entries.push(entry);
  }

  enqueueAuthorization(payloads: readonly DeliverPayload[]): void {
    for (const payload of payloads) {
      const attemptId = authorizationAttemptId(payload);
      if (attemptId === undefined) continue;
      if (
        this.entries.some(
          (entry) => entry.kind === "authorization" && entry.attemptId === attemptId,
        )
      )
        continue;
      this.entries.push({
        attemptId,
        kind: "authorization",
        payload,
        sequence: this.nextSequence++,
      });
    }
  }

  takeAuthorizations(attemptIds: ReadonlySet<string>): DeliverPayload[] | undefined {
    const taken = this.entries.filter(
      (entry): entry is QueuedAuthorization =>
        entry.kind === "authorization" && attemptIds.has(entry.attemptId),
    );
    if (
      taken.length === 0 ||
      new Set(taken.map((entry) => entry.attemptId)).size < attemptIds.size
    ) {
      return undefined;
    }
    this.retain((entry) => !taken.includes(entry as QueuedAuthorization));
    return taken.map((entry) => entry.payload);
  }

  sequencesBeforeControl(): readonly number[] {
    const control = this.entries.findIndex((entry) => entry.kind === "control");
    return (control === -1 ? this.entries : this.entries.slice(0, control)).flatMap((entry) =>
      entry.kind === "delivery" ? [entry.sequence] : [],
    );
  }

  delivery(sequence: number): DeliverHookPayload | undefined {
    return this.queued(sequence)?.delivery;
  }

  context(sequence: number): string | undefined {
    return this.queued(sequence)?.context;
  }

  replaceDelivery(
    sequence: number,
    delivery: DeliverHookPayload | undefined,
    context = this.context(sequence),
  ): void {
    const index = this.entries.findIndex(
      (entry) => entry.kind === "delivery" && entry.sequence === sequence,
    );
    if (index < 0) return;
    if (delivery === undefined) {
      this.entries.splice(index, 1);
      return;
    }
    this.entries[index] = {
      ...(context !== undefined && { context }),
      delivery,
      kind: "delivery",
      sequence,
    };
  }

  private queued(sequence: number): QueuedDelivery | undefined {
    return this.entries.find(
      (candidate): candidate is QueuedDelivery =>
        candidate.kind === "delivery" && candidate.sequence === sequence,
    );
  }

  takeSteering(
    admitted: ReadonlySet<number>,
    turn: SteeringTurn,
    options?: SteeringOptions,
  ): TurnSelection | undefined {
    const eligible = this.entries.filter(
      (entry): entry is QueuedDelivery =>
        entry.kind === "delivery" &&
        admitted.has(entry.sequence) &&
        isSteeringDelivery(entry.delivery, turn, {
          heldOnPerson:
            (options?.heldSince !== undefined && entry.sequence >= options.heldSince) ||
            options?.heldOnPersonSequences?.has(entry.sequence) === true,
          paused: options?.paused,
        }),
    );
    const first = eligible[0];
    if (first === undefined) return undefined;
    const end = eligible.findIndex(
      (entry, index) => index > 0 && !canCoalesceSteering(first.delivery, entry.delivery, turn),
    );
    const steering = end === -1 ? eligible : eligible.slice(0, end);
    this.retain((entry) => entry.kind !== "delivery" || !steering.includes(entry));
    for (const entry of steering) {
      if (entry.delivery.handoffPortal !== undefined) {
        this.recordUnusedPortal(entry.delivery.handoffPortal.hook);
      }
    }
    return {
      ...contextOf(steering),
      delivery: withoutHandoffPortal(combine(steering)),
      handoffEligible: false,
      kind: "turn",
      sequences: steering.map(({ sequence }) => sequence),
    };
  }

  takeNext(options?: { readonly freshSequence?: number }): SessionInputSelection | undefined {
    this.retain((entry) => entry.kind !== "authorization");
    const first = this.entries.shift() as QueuedDelivery | QueuedControl | undefined;
    if (first === undefined) return undefined;
    if (first.kind === "control")
      return first.origin === undefined
        ? { control: first.control, kind: "control" }
        : { control: first.control, kind: "control", origin: first.origin };

    const turnEntries = [first, ...this.takeFollowingDeliveriesFrom(first)];
    const sequences = turnEntries.map(({ sequence }) => sequence);
    const combined = combine(turnEntries);
    const handoffEligible =
      sequences.length === 1 &&
      sequences[0] === options?.freshSequence &&
      combined.caller === undefined &&
      this.entries.length === 0;
    if (!handoffEligible) {
      for (const entry of turnEntries) {
        if (entry.delivery.handoffPortal !== undefined) {
          this.recordUnusedPortal(entry.delivery.handoffPortal.hook);
        }
      }
    }
    return {
      ...contextOf(turnEntries),
      delivery: handoffEligible ? combined : withoutHandoffPortal(combined),
      handoffEligible,
      kind: "turn",
      sequences,
    };
  }

  private takeFollowingDeliveriesFrom(first: QueuedDelivery): QueuedDelivery[] {
    const following: QueuedDelivery[] = [];
    if (first.delivery.reply === true) return following;
    let callId = first.delivery.caller?.callId;
    while (true) {
      const next = this.entries[0];
      if (
        next?.kind !== "delivery" ||
        !canCoalesceFollowup(first.delivery.auth, callId, next.delivery)
      ) {
        break;
      }
      following.push(next);
      this.entries.shift();
      callId ??= next.delivery.caller?.callId;
    }
    return following;
  }

  private retain(predicate: (entry: QueuedSessionInput) => boolean): void {
    const kept = this.entries.filter(predicate);
    this.entries.splice(0, this.entries.length, ...kept);
  }
}

function contextOf(entries: readonly QueuedDelivery[]): Pick<TurnSelection, "context"> {
  const context = entries.flatMap((entry) => (entry.context === undefined ? [] : [entry.context]));
  return context.length === 0 ? {} : { context };
}

function combine(entries: readonly DeliveryAdmission[]): DeliverHookPayload {
  if (entries.length === 1) return entries[0]!.delivery;
  return coalesceDeliveries(entries.map(({ delivery }) => delivery));
}

function authorizationAttemptId(payload: DeliverPayload): string | undefined {
  const callback = payload["authorizationCallback"] as { readonly attemptId?: unknown } | undefined;
  return typeof callback?.attemptId === "string" ? callback.attemptId : undefined;
}
