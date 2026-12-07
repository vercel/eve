import { pendingSessionEnd } from "#definitions/continuation.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import { settleControlDeliveryStep } from "#execution/session/settle-control-delivery-step.js";
import type { ControlOrigin } from "#execution/session/input-queue.js";
import type { DeliverHookPayload, TurnCaller } from "#channel/types.js";
import { mapHeldAnswersStep } from "#execution/proxied-deliver-step.js";
import { routeDeliverToChildren } from "#execution/route-child-delivery.js";
import { admitSessionInboxPayload } from "#execution/session/admission.js";
import {
  cancelsRunningTurn,
  isSteeringDelivery,
  isSteeringMessage,
  type SteeringOptions,
  type SteeringTurn,
} from "#kernel/admission.js";
import { routeSelectedDelivery } from "#execution/session/route-selected-delivery.js";
import type { SessionExecutionInput } from "#execution/session/turn.js";
import { canSupersedeWaitingTasks, shouldSupersedeWaitingTasks } from "#execution/tasks/session.js";
import { createTurnControl, type TurnControl } from "#execution/session/turn-control.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { decodeSessionInboxPayload } from "#execution/session-inbox/protocol.js";
import {
  isAgentSessionMessage,
  runMessageBatchBudget,
  type WorkflowToolRunMessage,
} from "#execution/tools/workflow/messages.js";
import {
  isAppliedRunMessage,
  takeLeadingAppliedRunMessages,
} from "#execution/session-workflow-tool-run.js";
import type { AppliedRunMessage } from "#execution/tools/workflow/apply-run-messages.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import { openRequests, openSignIns } from "#protocol/session-projection/reader.js";
import { activeTurnId, storedProjection, turnPosition } from "#harness/session-machine/view.js";
import { coalesceDeliveries, selectDeliveryPayloads } from "#execution/session/delivery-batches.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { RuntimeActionResult } from "#shared/action-types.js";
import { answersDeliveryId } from "#shared/answers-delivery-id.js";

export type RuntimeEvent =
  | { readonly kind: "runtime-action-result"; readonly results: readonly RuntimeActionResult[] }
  | { readonly kind: "workflow"; readonly message: WorkflowToolRunMessage }
  | { readonly kind: "steering" }
  | { readonly kind: "timeout"; readonly callId: string }
  | { readonly kind: "input" }
  | "cancelled";

interface TrackedDelivery {
  admittedAtPosition: number;
  routedToChildren: boolean;
  mappedForHeldRequest: boolean;
  reportedSteering: boolean;
  supersededWaiting: boolean;
}

export class ActiveTurn {
  private readonly tracked = new Map<number, TrackedDelivery>();
  private readonly runtimeResults: RuntimeEvent[] = [];
  private readonly controller: AbortController;
  #cancelledBy: ControlOrigin | undefined;
  readonly #control: boolean;
  private readonly expectedTurnId: string;
  private readonly input: SessionExecutionInput;
  private readonly identity: SteeringTurn;
  private readonly unsubscribe: () => void;
  private unsubscribeDelivery: () => void;
  private steeringController: AbortController;
  caller: TurnCaller | undefined;
  compacted = false;

  constructor(
    input: SessionExecutionInput,
    owner: {
      readonly caller: TurnCaller | undefined;
      readonly control?: boolean;
      readonly principal: string;
    },
    control: TurnControl = createTurnControl(),
  ) {
    this.controller = control.cancellation;
    this.steeringController = control.steering;
    this.input = input;
    this.caller = owner.caller;
    this.#control = owner.control === true;
    this.identity = { callerCallId: owner.caller?.callId, principal: owner.principal };
    this.expectedTurnId = activeTurnId(
      turnPosition(storedProjection(readDurableSession(input.cursor.sessionState).state)),
    );
    this.unsubscribe = input.inbox.onInterrupt((payload) => {
      if (this.cancelsThisTurn(payload)) this.abort();
    });
    this.unsubscribeDelivery = input.inbox.onDelivery(this.signalSteering);
  }

  private readonly signalSteering = (payload: SessionInboxPayload): void => {
    let delivery;
    try {
      delivery = decodeSessionInboxPayload(payload);
    } catch {
      return;
    }
    if (
      delivery.kind === "deliver" &&
      !this.input.queue.isDuplicate(delivery) &&
      isSteeringMessage(delivery, this.identity, { paused: this.awaitsPerson }) &&
      !this.input.cursor.sessionState.hasProxyInputRequests
    )
      this.steeringController.abort();
  };

  private get awaitsPerson(): boolean {
    const { state } = readDurableSession(this.input.cursor.sessionState);
    const view = storedProjection(state).view;
    return openRequests(view).length > 0 || openSignIns(view).length > 0;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  dispose(): void {
    this.unsubscribe();
    this.unsubscribeDelivery();
  }

  get steeringSignal(): AbortSignal {
    return this.steeringController.signal;
  }

  private resetSteering(): void {
    if (!this.steeringController.signal.aborted) return;
    this.unsubscribeDelivery();
    this.steeringController = new AbortController();
    this.unsubscribeDelivery = this.input.inbox.onDelivery(this.signalSteering);
  }

  private steersNow(sequence: number): boolean {
    const delivery = this.input.queue.delivery(sequence);
    return (
      delivery !== undefined &&
      isSteeringMessage(delivery, this.identity, { paused: this.awaitsPerson })
    );
  }

  private forget(sequence: number): void {
    this.tracked.delete(sequence);
  }

  async admitBoundary(settled = false): Promise<void> {
    const pending = this.input.inbox.drain();
    for (const payload of pending) await this.admit(payload, settled);
  }

  async takeSteering(options?: SteeringOptions): Promise<
    | {
        readonly delivery: DeliverHookPayload;
        readonly supersedeWaitingTasksBefore?: number;
      }
    | undefined
  > {
    const steering: DeliverHookPayload[] = [];
    let supersedeWaitingTasksBefore: number | undefined;
    while (true) {
      const heldOnPersonSequences = new Set(
        [...this.tracked].flatMap(([sequence, flags]) =>
          flags.supersededWaiting ? [sequence] : [],
        ),
      );
      const messageEntriesBySequence = new Map(
        [...this.tracked].flatMap(([sequence, flags]) => {
          const delivery = this.input.queue.delivery(sequence);
          if (delivery === undefined || !delivery.payloads.some((p) => p.message !== undefined)) {
            return [];
          }
          const deliveryIds = (delivery.deliveryMetadata ?? [])
            .filter((metadata) => delivery.payloads[metadata.payloadIndex]?.message !== undefined)
            .map((metadata) => metadata.deliveryId);
          return [[sequence, { deliveryIds, position: flags.admittedAtPosition }] as const];
        }),
      );
      const selection = this.input.queue.takeSteering(new Set(this.tracked.keys()), this.identity, {
        ...options,
        heldOnPersonSequences,
        paused: this.awaitsPerson,
      });
      if (selection === undefined) break;
      for (const sequence of selection.sequences) this.forget(sequence);
      const routed = await routeSelectedDelivery(selection, this.input.cursor);
      if (routed.kind === "cancel-turn") {
        this.abort();
        break;
      }
      if (routed.kind === "turn") {
        if (
          canSupersedeWaitingTasks(
            routed.delivery,
            this.input.cursor.serializedContext,
            this.identity,
          )
        ) {
          const remainingMessageDeliveryIds = new Set(
            (routed.delivery.deliveryMetadata ?? [])
              .filter(
                (metadata) =>
                  routed.delivery.payloads[metadata.payloadIndex]?.message !== undefined,
              )
              .map((metadata) => metadata.deliveryId),
          );
          const messagePositions = selection.sequences.flatMap((sequence) => {
            const entry = messageEntriesBySequence.get(sequence);
            if (entry === undefined) return [];
            if (
              remainingMessageDeliveryIds.size > 0 &&
              entry.deliveryIds.length > 0 &&
              !entry.deliveryIds.some((id) => remainingMessageDeliveryIds.has(id))
            ) {
              return [];
            }
            return [entry.position];
          });
          if (messagePositions.length > 0) {
            supersedeWaitingTasksBefore = Math.max(...messagePositions);
          }
        }
        steering.push(routed.delivery);
        break;
      }
    }
    this.resetSteering();
    if (
      !this.input.cursor.sessionState.hasProxyInputRequests &&
      [...this.tracked.keys()].some((sequence) => this.steersNow(sequence))
    )
      this.steeringController.abort();
    if (steering.length === 0) return undefined;
    const delivery = steering.length === 1 ? steering[0]! : coalesceDeliveries(steering);
    if (delivery.caller !== undefined) this.caller = delivery.caller;
    return {
      delivery,
      ...(supersedeWaitingTasksBefore !== undefined && { supersedeWaitingTasksBefore }),
    };
  }

  takeBoundaryMessages(
    only?: (message: WorkflowToolRunMessage) => boolean,
  ): WorkflowToolRunMessage[] {
    const taken: WorkflowToolRunMessage[] = [];
    const kept: RuntimeEvent[] = [];
    for (const event of this.runtimeResults) {
      const message = asBoundaryMessage(event);
      if (message === undefined || (only !== undefined && !only(message))) kept.push(event);
      else taken.push(message);
    }
    this.runtimeResults.splice(0, this.runtimeResults.length, ...kept);
    return taken;
  }

  takeAppliedRunMessages(): AppliedRunMessage[] {
    const admits = runMessageBatchBudget();
    const taken: AppliedRunMessage[] = [];
    for (let next = this.runtimeResults[0]; next !== undefined; next = this.runtimeResults[0]) {
      if (
        next === "cancelled" ||
        next.kind !== "workflow" ||
        !isAppliedRunMessage(next.message) ||
        !admits(next.message)
      )
        return taken;
      taken.push(next.message);
      this.runtimeResults.shift();
    }
    return [...taken, ...takeLeadingAppliedRunMessages(this.input.inbox, admits)];
  }

  async nextRuntimeEvent(timers: readonly Promise<string>[]): Promise<RuntimeEvent> {
    while (true) {
      const steered = await this.routeAdmittedToChildren();
      if (
        this.signal.aborted ||
        pendingSessionEnd(this.input.cursor.serializedContext) !== undefined
      ) {
        this.abort();
        return "cancelled";
      }
      if (steered) return { kind: "steering" };
      const event = this.runtimeResults.shift();
      if (event !== undefined) return event;
      const elapsed = await this.waitForInboxOrTimer(timers);
      if (elapsed !== undefined) return { callId: elapsed, kind: "timeout" };
      const payload = await this.input.inbox.next();
      if (payload === undefined)
        throw new Error("Session inbox closed before runtime actions completed.");
      if (await this.admit(payload)) return { kind: "input" };
      if (pendingSessionEnd(this.input.cursor.serializedContext) !== undefined) {
        this.abort();
        return "cancelled";
      }
    }
  }

  async takeAnswers(requestIds: ReadonlySet<string>): Promise<
    | {
        readonly delivery: DeliverHookPayload;
        readonly supersedeWaitingTasksBefore?: number;
      }
    | undefined
  > {
    for (const [sequence, flags] of this.tracked) {
      let delivery = this.input.queue.delivery(sequence);
      if (delivery === undefined) continue;
      const responses = delivery.payloads.flatMap((payload) => payload.answers ?? []);
      if (responses.length === 0) continue;
      if (!responses.some((response) => requestIds.has(response.interactionId))) {
        if (flags.mappedForHeldRequest) continue;
        flags.mappedForHeldRequest = true;
        const target = delivery;
        const mapped = await this.input.cursor.advance((state) =>
          mapHeldAnswersStep({ delivery: target, requestIds: [...requestIds], ...state }),
        );
        if (mapped.delivery === undefined) continue;
        delivery = mapped.delivery;
      }
      const admittedAtPosition = flags.admittedAtPosition;
      this.forget(sequence);
      const split = isSteeringDelivery(delivery, this.identity, { heldOnPerson: true })
        ? undefined
        : splitAnswers(delivery);
      this.input.queue.replaceDelivery(sequence, split?.rest);
      const chosen = split?.answers ?? delivery;
      const supersedeWaitingTasksBefore =
        split === undefined &&
        canSupersedeWaitingTasks(chosen, this.input.cursor.serializedContext, this.identity)
          ? admittedAtPosition
          : undefined;
      return {
        delivery: chosen,
        ...(supersedeWaitingTasksBefore !== undefined && { supersedeWaitingTasksBefore }),
      };
    }
    return undefined;
  }

  private async waitForInboxOrTimer(
    timers: readonly Promise<string>[],
  ): Promise<string | undefined> {
    if (timers.length === 0 || this.input.inbox.hasPending()) return undefined;
    const inboxReady = this.input.inbox.whenPending().then(() => undefined);
    return await Promise.race([inboxReady, ...timers]);
  }

  private cancelsThisTurn(payload: SessionInboxPayload): boolean {
    return cancelsRunningTurn(payload, {
      control: this.#control,
      expectedTurnId: this.expectedTurnId,
    });
  }

  private async admit(value: SessionInboxPayload, settled = false): Promise<boolean> {
    const admitted = await admitSessionInboxPayload(value, this.input);
    switch (admitted.kind) {
      case "delivery":
        this.tracked.set(admitted.admission.sequence, {
          admittedAtPosition: storedProjection(
            readDurableSession(this.input.cursor.sessionState).state,
          ).view.position,
          mappedForHeldRequest: false,
          reportedSteering: false,
          routedToChildren: false,
          supersededWaiting: false,
        });
        return true;
      case "runtime-action-result":
        this.runtimeResults.push({
          kind: "runtime-action-result",
          results: admitted.payload.results,
        });
        return false;
      case "workflow":
        this.runtimeResults.push({ kind: "workflow", message: admitted.message });
        return false;
      case "cancel":
        if (
          (!settled || value.kind !== "cancel") &&
          this.cancelsThisTurn(value) &&
          this.#cancelledBy === undefined
        ) {
          this.#cancelledBy ??= admitted.origin;
          this.abort();
        } else if (admitted.origin !== undefined) {
          const control = controlDeliveryOf(admitted.origin);
          await this.input.cursor.advance((state) =>
            settleControlDeliveryStep({
              ...state,
              settlement: { control, outcome: "ignored", source: "cancel" },
            }),
          );
        }
        return false;
      case "unsupported": {
        const { settlement } = admitted;
        await this.input.cursor.advance((state) =>
          settleControlDeliveryStep({ ...state, settlement }),
        );
        return false;
      }
      case "consumed":
        return value.kind === "authorization-callback";
    }
  }

  private async routeAdmittedToChildren(): Promise<boolean> {
    let steered = false;
    for (const [sequence, flags] of this.tracked) {
      const delivery = this.input.queue.delivery(sequence);
      if (delivery === undefined) {
        this.forget(sequence);
        continue;
      }
      if (!flags.routedToChildren) {
        flags.routedToChildren = true;
        const routed = await this.input.cursor.advance((state) =>
          routeDeliverToChildren({ delivery, ...state }),
        );
        if (routed.kind === "cancel-turn") {
          this.input.queue.replaceDelivery(sequence, undefined);
          this.forget(sequence);
          this.abort();
          return false;
        }
        this.input.queue.replaceDelivery(sequence, routed.remainder);
        if (routed.remainder === undefined) {
          this.forget(sequence);
          continue;
        }
        if (
          shouldSupersedeWaitingTasks(this.input.cursor, routed.remainder, this.identity, {
            introducedBefore: flags.admittedAtPosition,
          })
        ) {
          flags.supersededWaiting = true;
        }
      }
      if (flags.reportedSteering || (!flags.supersededWaiting && !this.steersNow(sequence)))
        continue;
      flags.reportedSteering = true;
      steered = true;
    }
    return steered;
  }

  get cancelledBy(): ControlOrigin | undefined {
    return this.#cancelledBy;
  }

  abort(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort(new TurnCancelledError());
  }
}

function asBoundaryMessage(event: RuntimeEvent): WorkflowToolRunMessage | undefined {
  if (event === "cancelled" || event.kind !== "workflow") return undefined;
  if (event.message.from.taskId !== undefined) return event.message;
  if (isAgentSessionMessage(event.message)) return event.message;
  return undefined;
}

function splitAnswers(delivery: DeliverHookPayload): {
  readonly answers: DeliverHookPayload;
  readonly rest: DeliverHookPayload | undefined;
} {
  const answers = delivery.payloads.flatMap((payload, index) =>
    payload.answers === undefined ? [] : [{ index, payload: { answers: payload.answers } }],
  );
  const rest = delivery.payloads.flatMap((payload, index) => {
    if (payload.message === undefined) return [];
    const { answers: _answers, ...other } = payload;
    return [{ index, payload: other }];
  });
  const selectedAnswers = selectDeliveryPayloads(delivery, answers);
  const messageIndices = new Set(rest.map(({ index }) => index));
  return {
    answers: {
      ...selectedAnswers,
      deliveryMetadata: selectedAnswers.deliveryMetadata?.map((entry) => ({
        ...entry,
        deliveryId: messageIndices.has(answers[entry.payloadIndex]!.index)
          ? answersDeliveryId(entry.deliveryId)
          : entry.deliveryId,
      })),
    },
    rest: rest.length === 0 ? undefined : selectDeliveryPayloads(delivery, rest),
  };
}
