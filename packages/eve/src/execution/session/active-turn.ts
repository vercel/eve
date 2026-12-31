import { pendingSessionEnd } from "#definitions/continuation.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import { settleControlDeliveryStep } from "#hosts/workflow/session/settle-control-delivery-step.js";
import type { ControlOrigin } from "#execution/session/input-queue.js";
import type {
  DeliverHookPayload,
  SubagentInteractionHookPayload,
  TurnCaller,
} from "#channel/types.js";
import { childResultWakesFrom } from "#execution/agent-sessions/child-wake.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import { mapHeldAnswersStep } from "#hosts/workflow/runtime/proxied-deliver-step.js";
import { ingestDelivery } from "#execution/session/ingest-delivery.js";
import { admitSessionInboxPayload } from "#execution/session/admission.js";
import {
  cancelsRunningTurn,
  isSteeringDelivery,
  isSteeringMessage,
  type SteeringOptions,
  type SteeringTurn,
} from "#kernel/admission.js";
import { ANONYMOUS_PRINCIPAL } from "#kernel/principal.js";
import type { SessionExecutionInput } from "#execution/session/turn.js";
import type { TurnStepPayload } from "#execution/session/turn-step-types.js";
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
  takeLeadingContinuationWakeMessages,
} from "#execution/session/workflow-tool-run.js";
import {
  isContinuationWakeMessage,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import type { AppliedRunMessage } from "#hosts/workflow/tools/apply-run-messages.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import { openRequests, openSignIns } from "#protocol/session-projection/reader.js";
import { activeTurnId, storedProjection, turnPosition } from "#harness/session-machine/view.js";
import { selectDeliveryPayloads } from "#execution/session/delivery-batches.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import type { RuntimeActionResult } from "#shared/action-types.js";
import { answersDeliveryId } from "#shared/answers-delivery-id.js";

export type RuntimeEvent =
  | { readonly kind: "runtime-action-result"; readonly results: readonly RuntimeActionResult[] }
  | { readonly kind: "subagent-interaction"; readonly payload: SubagentInteractionHookPayload }
  | { readonly kind: "workflow"; readonly message: WorkflowToolRunMessage }
  | { readonly kind: "steering" }
  | { readonly kind: "timeout"; readonly callId: string }
  | { readonly kind: "input" }
  | "cancelled";

interface TrackedDelivery {
  mappedForHeldRequest: boolean;
  reportedSteering: boolean;
}

type Steering = Pick<TurnStepPayload, "context"> & { readonly delivery: DeliverHookPayload };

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
      delivery.offeredTakeover?.runId === this.input.inbox.ownerRunId()
    ) {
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

  get awaitsPerson(): boolean {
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

  private signalTrackedSteering(): void {
    if (
      !this.input.cursor.sessionState.hasProxyInputRequests &&
      [...this.tracked.keys()].some((sequence) => this.steersNow(sequence))
    )
      this.steeringController.abort();
  }

  private steersNow(sequence: number): boolean {
    const delivery = this.input.queue.delivery(sequence);
    return (
      delivery !== undefined &&
      ((this.input.queue.context(sequence) !== undefined &&
        isSteeringDelivery(delivery, this.identity, { heldOnPerson: true })) ||
        isSteeringMessage(delivery, this.identity, { paused: this.awaitsPerson }))
    );
  }

  private forget(sequence: number): void {
    this.tracked.delete(sequence);
  }

  async admitWaiting(): Promise<void> {
    if (this.#control || this.identity.principal === ANONYMOUS_PRINCIPAL) return;
    for (const sequence of this.input.queue.sequencesBeforeControl()) await this.ingest(sequence);
    this.signalTrackedSteering();
  }

  async admitBoundary(settled = false): Promise<void> {
    const pending = this.input.inbox.drain();
    for (const payload of pending) await this.admit(payload, settled);
  }

  takeSteering(options?: SteeringOptions): Steering | undefined {
    const heldOnPersonSequences = new Set<number>(options?.heldOnPersonSequences);
    for (const sequence of this.tracked.keys()) {
      if (this.input.queue.context(sequence) !== undefined) heldOnPersonSequences.add(sequence);
    }
    const selection = this.input.queue.takeSteering(new Set(this.tracked.keys()), this.identity, {
      ...options,
      ...(heldOnPersonSequences.size > 0 && { heldOnPersonSequences }),
      paused: this.awaitsPerson,
    });
    for (const sequence of selection?.sequences ?? []) this.forget(sequence);
    this.resetSteering();
    this.signalTrackedSteering();
    if (selection === undefined) return undefined;
    const { context, delivery } = selection;
    if (delivery.caller !== undefined) this.caller = delivery.caller;
    return context === undefined ? { delivery } : { context, delivery };
  }

  private drainRuntimeResults<T>(
    extract: (event: Exclude<RuntimeEvent, "cancelled">) => readonly T[] | T | undefined,
  ): T[] {
    const taken: T[] = [];
    const kept: RuntimeEvent[] = [];
    for (const event of this.runtimeResults) {
      if (event === "cancelled") {
        kept.push(event);
        continue;
      }
      const value = extract(event);
      if (value === undefined) kept.push(event);
      else if (Array.isArray(value)) taken.push(...value);
      else taken.push(value as T);
    }
    this.runtimeResults.splice(0, this.runtimeResults.length, ...kept);
    return taken;
  }

  takeSubagentInteractions(): SubagentInteractionHookPayload[] {
    return this.drainRuntimeResults((event) =>
      event.kind === "subagent-interaction" ? event.payload : undefined,
    );
  }

  takeChildResultWakes(): ContinuationWakePayload[] {
    const taken = this.drainRuntimeResults((event) =>
      event.kind === "runtime-action-result" ? childResultWakesFrom(event.results) : undefined,
    );
    const leading = this.input.inbox.takeLeading(
      (
        payload,
      ): payload is Extract<SessionInboxPayload, { readonly kind: "runtime-action-result" }> =>
        payload.kind === "runtime-action-result",
    );
    for (const item of leading) {
      taken.push(...childResultWakesFrom(item.results));
    }
    return taken;
  }

  takeBoundaryMessages(
    only?: (message: WorkflowToolRunMessage) => boolean,
  ): WorkflowToolRunMessage[] {
    return this.drainRuntimeResults((event) => {
      const message = asBoundaryMessage(event);
      return message === undefined || (only !== undefined && !only(message)) ? undefined : message;
    });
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

  takeContinuationWakes(): WorkflowToolWakeMessage[] {
    const admits = runMessageBatchBudget();
    const taken: WorkflowToolWakeMessage[] = [];
    const kept: RuntimeEvent[] = [];
    let blocked = false;
    for (const event of this.runtimeResults) {
      if (event !== "cancelled" && event.kind === "workflow") {
        if (!blocked && isContinuationWakeMessage(event.message) && admits(event.message)) {
          taken.push(event.message);
          continue;
        }
        blocked = true;
      }
      kept.push(event);
    }
    this.runtimeResults.splice(0, this.runtimeResults.length, ...kept);
    if (blocked) return taken;
    return [...taken, ...takeLeadingContinuationWakeMessages(this.input.inbox, admits)];
  }

  takeLeadingContinuationWakes(admits = runMessageBatchBudget()): WorkflowToolWakeMessage[] {
    const taken: WorkflowToolWakeMessage[] = [];
    for (let next = this.runtimeResults[0]; next !== undefined; next = this.runtimeResults[0]) {
      if (
        next === "cancelled" ||
        next.kind !== "workflow" ||
        !isContinuationWakeMessage(next.message) ||
        !admits(next.message)
      )
        return taken;
      taken.push(next.message);
      this.runtimeResults.shift();
    }
    return [...taken, ...takeLeadingContinuationWakeMessages(this.input.inbox, admits)];
  }

  async nextRuntimeEvent(timers: readonly Promise<string>[]): Promise<RuntimeEvent> {
    while (true) {
      const steered = this.reportSteering();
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

  async takeAnswers(requestIds: ReadonlySet<string>): Promise<Steering | undefined> {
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
      this.forget(sequence);
      const context = this.input.queue.context(sequence);
      const split = isSteeringDelivery(delivery, this.identity, { heldOnPerson: true })
        ? undefined
        : splitAnswers(delivery);
      this.input.queue.replaceDelivery(sequence, split?.rest);
      if (split !== undefined) return { delivery: split.answers };
      return context === undefined ? { delivery } : { context: [context], delivery };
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
        return settled || (await this.ingest(admitted.admission.sequence));
      case "runtime-action-result":
        this.runtimeResults.push({
          kind: "runtime-action-result",
          results: admitted.payload.results,
        });
        return false;
      case "subagent-interaction":
        this.runtimeResults.push({
          kind: "subagent-interaction",
          payload: admitted.payload,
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

  private async ingest(sequence: number): Promise<boolean> {
    const delivery = this.input.queue.delivery(sequence);
    if (delivery === undefined) return false;
    const ingested = await this.input.cursor.advance((state) =>
      ingestDelivery({ ...state, delivery, turn: this.identity }),
    );
    if (ingested.kind === "cancel-turn" || ingested.kind === "consumed") {
      this.input.queue.replaceDelivery(sequence, undefined);
      if (ingested.kind === "cancel-turn") this.abort();
      return false;
    }
    this.input.queue.replaceDelivery(
      sequence,
      ingested.delivery,
      ingested.kind === "steer" ? ingested.context : undefined,
    );
    this.tracked.set(sequence, { mappedForHeldRequest: false, reportedSteering: false });
    return true;
  }

  private reportSteering(): boolean {
    let steered = false;
    for (const [sequence, flags] of this.tracked) {
      if (this.input.queue.delivery(sequence) === undefined) {
        this.forget(sequence);
        continue;
      }
      if (flags.reportedSteering || !this.steersNow(sequence)) continue;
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
  if (isContinuationWakeMessage(event.message)) return undefined;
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
