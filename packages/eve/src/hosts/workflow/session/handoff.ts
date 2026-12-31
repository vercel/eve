import { createHook, getWorkflowMetadata, sleep, type Hook } from "@workflow/core";

import { readAcceptedDeploymentId } from "#hosts/workflow/session/accepted-deployment.js";
import {
  claimHookOwnership,
  disposeHook,
  isHookConflictError,
} from "#hosts/workflow/runtime/hook-ownership.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";
import {
  createLocalCancelController,
  type SessionHandoverPayload,
  type SessionInboxHandle,
  type SessionInboxPayload,
} from "#execution/session-inbox/inbox.js";
import type { TurnSelection } from "#execution/session/input-queue.js";
import {
  handoffLeaseToken,
  MAX_HANDOFF_OFFER_BYTES,
  type OfferedTakeoverTag,
  type SessionHandoffStart,
  type WorkflowEntryResult,
} from "#execution/session/entry-input.js";
import type { DeliverHookPayload } from "#channel/types.js";
import {
  hasRunEndedStep,
  publishHandoffOfferStep,
  reportHandoverPartStuckStep,
  reportSessionHandoffRetainedStep,
  reportSessionTakenOverOutsideAttemptStep,
  sendSessionHandoverPartStep,
  startSuccessorStep,
} from "#hosts/workflow/session/handoff-steps.js";
import type { WriteHandoffOfferOutcome } from "#hosts/workflow/session/handoff-offer.js";
import {
  abandonHandoverIfRunEnds,
  watchRunEnd,
  type RunWatch,
} from "#hosts/workflow/session/run-watch.js";
import { isSessionStateIdleForHandoff } from "#hosts/workflow/session/handoff-state.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
  type SessionTransferState,
} from "#execution/session/checkpoint.js";
import { isObject } from "#shared/guards.js";

export type SessionOwnerActivation =
  | {
      readonly kind: "incompatible";
      readonly reason: "checkpoint-version";
      readonly runId?: string;
      readonly payloads: readonly SessionInboxPayload[];
    }
  | {
      readonly kind: "failed";
      readonly claimedHooks?: boolean;
      readonly error: unknown;
      readonly runId?: string;
      readonly payloads: readonly SessionInboxPayload[];
    };

interface SessionHandoffInput {
  readonly checkpoint: Omit<
    SessionCheckpoint,
    "admittedDeliveryKeys" | "history" | "serializedContext" | "sessionState" | "version"
  >;
  readonly deploymentId: string;
  readonly inbox: SessionInboxHandle;
  readonly isInitialOwner: boolean;
  readonly offersSupported?: boolean;
  readonly sessionId: string;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

export async function claimHandoffHooks(
  inbox: SessionInboxHandle,
  input: {
    readonly attemptKey?: string;
    readonly hookTokens: readonly string[];
    readonly sessionId: string;
  },
): Promise<void> {
  const stableToken = sessionCommandHookToken(input.sessionId);
  const aliases = input.hookTokens.filter((token) => token !== stableToken);
  const firstOptions =
    input.attemptKey === undefined ? { force: true } : { force: true, handover: input.attemptKey };
  await inbox.claimSessionHooks(aliases.length > 0 ? aliases : input.hookTokens, firstOptions);
  if (aliases.length > 0 && aliases.length < input.hookTokens.length) {
    await inbox.claimSessionHook(stableToken, { force: true });
  }
}

export function sessionAnchorToken(sessionId: string): string {
  return `${sessionId}:anchor`;
}

export async function claimHandoffLease(attemptKey: string): Promise<void> {
  await claimHookOwnership(
    createHook<never>({ minRetention: "7d", token: handoffLeaseToken(attemptKey) }),
  );
}

type SessionTransferOutcome =
  | { readonly kind: "transferred" }
  | { readonly kind: "retained"; readonly reason: SessionRetainedReason };

type SessionRetainedReason =
  | "same-deployment"
  | "missing-deployment"
  | "not-idle"
  | "busy"
  | "activation-failed"
  | "checkpoint-incompatible"
  | "known-incompatible"
  | "unsupported-world";

type AttemptSettlement =
  | { readonly kind: "taken-over" }
  | { readonly kind: "candidate-ended" }
  | { readonly kind: "arrival" }
  | { readonly kind: "deadline" }
  | { readonly kind: "verdict"; readonly verdict: SessionOwnerActivation };

type AttemptFence =
  | { readonly kind: "won" }
  | { readonly kind: "done"; readonly runId: string }
  | { readonly kind: "live"; readonly runId: string };

function verdictRunId(settled: AttemptSettlement): string | undefined {
  return settled.kind === "verdict" ? settled.verdict.runId : undefined;
}

const HANDOFF_BOOT_DEADLINE_MS = 5 * 60_000;

export async function sendSessionHandover(input: {
  readonly attemptKey: string;
  readonly payloads: readonly SessionInboxPayload[];
  readonly sessionId: string;
}): Promise<void> {
  const { attemptKey, sessionId } = input;
  const payloads = input.payloads.filter(
    (payload): payload is SessionHandoverPayload["payloads"][number] => payload.kind !== "handover",
  );
  for (const [index, payload] of payloads.entries()) {
    const sent = await sendHandoverPart(
      { attemptKey, index, payloads: [payload] },
      sessionId,
      payloads.length,
    );
    if (sent === "session-ended") return;
  }
  await sendHandoverPart(
    { attemptKey, final: true, index: payloads.length, payloads: [] },
    sessionId,
    payloads.length,
  );
}

async function sendHandoverPart(
  part: Omit<SessionHandoverPayload, "kind">,
  sessionId: string,
  bufferedPayloadCount: number,
): Promise<"delivered" | "session-ended"> {
  for (let failures = 1, delaySeconds = 1; ; failures++) {
    try {
      return await sendSessionHandoverPartStep({ bufferedPayloadCount, part, sessionId });
    } catch (error) {
      if (failures === HANDOVER_PART_FAILURES_BEFORE_REPORT) {
        await reportHandoverPartStuckStep({
          attemptKey: part.attemptKey,
          error: isObject(error) && typeof error.message === "string" ? error.message : undefined,
          failures,
          index: part.index,
          sessionId,
        }).catch(() => {});
      }
      await sleep(delaySeconds * 1000);
      delaySeconds = Math.min(delaySeconds * 2, 60);
    }
  }
}

const HANDOVER_PART_FAILURES_BEFORE_REPORT = 5;

type RetainedAttempt = {
  readonly error?: unknown;
  readonly reason: "activation-failed" | "checkpoint-incompatible";
};

interface OpenHandoffOffer {
  readonly activation: Hook<SessionOwnerActivation>;
  readonly attempt: number;
  readonly attemptKey: string;
  readonly hookTokens: readonly string[];
}

interface SkippedOfferedDelivery {
  readonly deliveryId?: string;
  readonly idempotencyKey?: string;
  readonly targetDeploymentId: string;
}

function isMatchingOfferedTakeover(
  payload: SessionInboxPayload,
  tag: Pick<OfferedTakeoverTag, "attemptKey" | "runId">,
): boolean {
  if (payload.kind !== "send" && payload.kind !== "deliver") return false;
  return (
    payload.offeredTakeover?.attemptKey === tag.attemptKey &&
    payload.offeredTakeover.runId === tag.runId
  );
}

function findRetainedOfferedDelivery(
  payloads: readonly SessionInboxPayload[],
  attemptKey: string,
  runId: string,
): SkippedOfferedDelivery | undefined {
  for (const payload of payloads) {
    if (!isMatchingOfferedTakeover(payload, { attemptKey, runId })) continue;
    if (payload.kind === "send") {
      return {
        deliveryId: payload.delivery?.deliveryId,
        idempotencyKey: payload.idempotencyKey,
        targetDeploymentId: payload.offeredTakeover!.targetDeploymentId,
      };
    }
    if (payload.kind === "deliver") {
      return {
        deliveryId: payload.deliveryMetadata?.[0]?.deliveryId,
        idempotencyKey: payload.idempotencyKey,
        targetDeploymentId: payload.offeredTakeover!.targetDeploymentId,
      };
    }
  }
  return undefined;
}

function exceedsOfferSizeEstimate(value: unknown, maxBytes: number): boolean {
  const seen = new Set<object>();
  let bytes = 0;
  const visit = (node: unknown): boolean => {
    if (node === null || node === undefined) return false;
    if (typeof node === "string") {
      bytes += node.length;
      return bytes > maxBytes;
    }
    if (typeof node === "number" || typeof node === "boolean" || typeof node === "bigint") {
      bytes += 8;
      return bytes > maxBytes;
    }
    if (node instanceof Uint8Array) {
      bytes += node.byteLength;
      return bytes > maxBytes;
    }
    if (node instanceof ArrayBuffer) {
      bytes += node.byteLength;
      return bytes > maxBytes;
    }
    if (typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (visit(item)) return true;
      }
      return false;
    }
    for (const [key, entry] of Object.entries(node)) {
      bytes += key.length + 2;
      if (bytes > maxBytes || visit(entry)) return true;
    }
    return false;
  };
  return visit(value);
}

type WithdrawOfferResult = { readonly kind: "withdrawn" } | { readonly kind: "transferred" };

export class SessionHandoff {
  private readonly input: SessionHandoffInput;
  private anchor: Hook<WorkflowEntryResult> | undefined;
  private openOffer: OpenHandoffOffer | undefined;
  private withdrawingOffer: Promise<WithdrawOfferResult> | undefined;
  private transferred = false;
  private readonly staleActivations: Hook<SessionOwnerActivation>[] = [];
  private skippedOfferedDelivery: SkippedOfferedDelivery | undefined;
  private readonly incompatibleTargetDeploymentIds = new Set<string>();
  private attempts = 0;
  private worldUnsupported = false;

  constructor(input: SessionHandoffInput) {
    this.input = input;
  }

  get hasOpenOffer(): boolean {
    return this.openOffer !== undefined;
  }

  async publishOffer(state: SessionTransferState): Promise<void> {
    const { inbox } = this.input;
    if (
      this.input.offersSupported !== true ||
      this.worldUnsupported ||
      this.openOffer !== undefined ||
      inbox.awaitingHandover ||
      inbox.claimedTokens.length === 0 ||
      !isSessionStateIdleForHandoff(state)
    ) {
      return;
    }
    const checkpoint: SessionCheckpoint = {
      ...this.input.checkpoint,
      ...state,
      version: SESSION_CHECKPOINT_VERSION,
    };
    if (exceedsOfferSizeEstimate(checkpoint, MAX_HANDOFF_OFFER_BYTES)) {
      await this.disposeStaleActivations();
      return;
    }
    this.ensureAnchor();
    const ownerRunId = getWorkflowMetadata().workflowRunId;
    const attempt = this.attempts++;
    const attemptKey = `${ownerRunId}:${String(attempt)}`;
    const hookTokens = [...inbox.claimedTokens];
    const activation = createHook<SessionOwnerActivation>({
      token: `${ownerRunId}:handoff:${String(attempt)}`,
    });
    const open: OpenHandoffOffer = { activation, attempt, attemptKey, hookTokens };
    this.openOffer = open;
    await this.disposeStaleActivations();
    if (this.openOffer !== open) return;
    let outcome: WriteHandoffOfferOutcome = "uncertain";
    try {
      outcome = await publishHandoffOfferStep({
        activationToken: activation.token,
        attemptKey,
        checkpoint,
        hookTokens,
        sessionId: this.input.sessionId,
        sessionWritable: this.input.sessionWritable,
        sourceRunId: ownerRunId,
      });
    } catch {
      outcome = "uncertain";
    }
    if (outcome === "skipped" && this.openOffer === open) {
      this.openOffer = undefined;
      await disposeHook(activation);
    }
  }

  async withdrawOffer(): Promise<WithdrawOfferResult> {
    if (this.transferred) return { kind: "transferred" };
    if (this.withdrawingOffer !== undefined) return await this.withdrawingOffer;
    const offer = this.openOffer;
    if (offer === undefined) return { kind: "withdrawn" };
    this.openOffer = undefined;
    const pending = this.runWithdrawOffer(offer)
      .then((result) => {
        if (result.kind === "transferred") this.transferred = true;
        return result;
      })
      .finally(() => {
        if (this.withdrawingOffer === pending) this.withdrawingOffer = undefined;
      });
    this.withdrawingOffer = pending;
    return await pending;
  }

  private async runWithdrawOffer(offer: OpenHandoffOffer): Promise<WithdrawOfferResult> {
    const fence = await this.fenceAttempt(offer.attemptKey);
    if (fence.kind === "won") {
      this.staleActivations.push(offer.activation);
      return { kind: "withdrawn" };
    }
    if (fence.kind === "done") {
      try {
        if (this.input.inbox.takenOver) {
          return await this.handOver(offer.attemptKey, {
            attemptKey: offer.attemptKey,
            runId: fence.runId,
          });
        }
        const retained = findRetainedOfferedDelivery(
          this.input.inbox.peek(),
          offer.attemptKey,
          fence.runId,
        );
        if (retained !== undefined) this.skippedOfferedDelivery = retained;
        await this.holdEveryToken(offer.hookTokens);
        await this.reportRetained(
          "activation-failed",
          retained?.targetDeploymentId ?? "unknown",
          new Error("The successor run ended before the handoff settled."),
        );
        return { kind: "withdrawn" };
      } finally {
        await disposeHook(offer.activation);
      }
    }
    const matched = findRetainedOfferedDelivery(
      this.input.inbox.peek(),
      offer.attemptKey,
      fence.runId,
    );
    const outcome = await this.superviseAttempt({
      activation: offer.activation,
      attemptKey: offer.attemptKey,
      candidateRunId: fence.runId,
      hookTokens: offer.hookTokens,
      offered: true,
      requiresBootDeadline: true,
      startedAt: Date.now(),
      targetDeploymentId: matched?.targetDeploymentId ?? "unknown",
    });
    if (outcome.kind === "transferred") return outcome;
    const retained =
      matched ??
      findRetainedOfferedDelivery(this.input.inbox.peek(), offer.attemptKey, fence.runId);
    if (retained !== undefined) this.skippedOfferedDelivery = retained;
    return { kind: "withdrawn" };
  }

  async tryTransfer(
    selection: TurnSelection,
    state: SessionTransferState,
  ): Promise<SessionTransferOutcome> {
    const { delivery } = selection;
    const targetDeploymentId = readAcceptedDeploymentId(delivery);
    if (targetDeploymentId === undefined) return { kind: "retained", reason: "missing-deployment" };
    if (targetDeploymentId === this.input.deploymentId)
      return { kind: "retained", reason: "same-deployment" };
    if (this.shouldSkipRetainedOfferedRetry(delivery, targetDeploymentId)) {
      this.skippedOfferedDelivery = undefined;
      return { kind: "retained", reason: "activation-failed" };
    }
    this.skippedOfferedDelivery = undefined;
    if (this.incompatibleTargetDeploymentIds.has(targetDeploymentId))
      return { kind: "retained", reason: "known-incompatible" };
    if (!selection.handoffEligible) return { kind: "retained", reason: "busy" };
    return await this.transfer(state, targetDeploymentId, { delivery });
  }

  private shouldSkipRetainedOfferedRetry(
    delivery: DeliverHookPayload,
    targetDeploymentId: string,
  ): boolean {
    const skipped = this.skippedOfferedDelivery;
    if (skipped === undefined || skipped.targetDeploymentId !== targetDeploymentId) return false;
    if (skipped.idempotencyKey !== undefined && delivery.idempotencyKey === skipped.idempotencyKey)
      return true;
    const deliveryId = delivery.deliveryMetadata?.[0]?.deliveryId;
    if (skipped.deliveryId !== undefined && deliveryId === skipped.deliveryId) return true;
    return skipped.idempotencyKey === undefined && skipped.deliveryId === undefined;
  }

  async tryCompactionTransfer(state: SessionTransferState): Promise<SessionTransferOutcome> {
    const { deploymentId } = this.input;
    if (this.incompatibleTargetDeploymentIds.has(deploymentId))
      return { kind: "retained", reason: "known-incompatible" };
    return await this.transfer(state, deploymentId, { reason: "compaction" });
  }

  async tryPrewarmTransfer(
    state: SessionTransferState,
    targetDeploymentId: string,
    sessionTimeoutDeadline: Date | undefined,
  ): Promise<SessionTransferOutcome> {
    if (targetDeploymentId === this.input.deploymentId)
      return { kind: "retained", reason: "same-deployment" };
    if (this.incompatibleTargetDeploymentIds.has(targetDeploymentId))
      return { kind: "retained", reason: "known-incompatible" };
    return await this.transfer(state, targetDeploymentId, {
      reason: "prewarm",
      sessionTimeoutDeadline,
    });
  }

  private async transfer(
    state: SessionTransferState,
    targetDeploymentId: string,
    start: SessionHandoffStart,
  ): Promise<SessionTransferOutcome> {
    const withdrawn = await this.withdrawOffer();
    if (withdrawn.kind === "transferred") return withdrawn;
    const { inbox } = this.input;
    if (this.worldUnsupported) return { kind: "retained", reason: "unsupported-world" };
    if (inbox.awaitingHandover) return { kind: "retained", reason: "busy" };
    if (!isSessionStateIdleForHandoff(state)) return { kind: "retained", reason: "not-idle" };
    const ownerRunId = getWorkflowMetadata().workflowRunId;
    const attempt = this.attempts++;
    const attemptKey = `${ownerRunId}:${String(attempt)}`;
    const hookTokens = inbox.claimedTokens;
    const activation = createHook<SessionOwnerActivation>({
      token: `${ownerRunId}:handoff:${String(attempt)}`,
    });
    this.ensureAnchor();
    const startedAt = Date.now();
    let candidateRunId: string;
    try {
      const started = await startSuccessorStep({
        ...start,
        activationToken: activation.token,
        anchorRunId: this.input.sessionId,
        attemptKey,
        checkpoint: { ...this.input.checkpoint, ...state, version: SESSION_CHECKPOINT_VERSION },
        hookTokens,
        sessionWritable: this.input.sessionWritable,
        sourceRunId: ownerRunId,
        targetDeploymentId,
      });
      if (started.kind === "not-idle") {
        await disposeHook(activation);
        return { kind: "retained", reason: "not-idle" };
      }
      if (started.kind === "unsupported") {
        this.worldUnsupported = true;
        await disposeHook(activation);
        return { kind: "retained", reason: "unsupported-world" };
      }
      candidateRunId = started.runId;
    } catch (error) {
      const fence = await this.fenceAttempt(attemptKey);
      if (fence.kind !== "live") {
        try {
          if (fence.kind === "done") await this.holdEveryToken(hookTokens);
          await this.reportRetained("activation-failed", targetDeploymentId, error);
          return { kind: "retained", reason: "activation-failed" };
        } finally {
          await disposeHook(activation);
        }
      }
      candidateRunId = fence.runId;
    }
    return await this.superviseAttempt({
      activation,
      attemptKey,
      candidateRunId,
      hookTokens,
      offered: false,
      requiresBootDeadline: start.delivery !== undefined,
      startedAt,
      targetDeploymentId,
    });
  }

  private async superviseAttempt(input: {
    readonly activation: Hook<SessionOwnerActivation>;
    readonly attemptKey: string;
    readonly candidateRunId: string;
    readonly hookTokens: readonly string[];
    readonly offered: boolean;
    readonly requiresBootDeadline: boolean;
    readonly startedAt: number;
    readonly targetDeploymentId: string;
  }): Promise<SessionTransferOutcome> {
    const { activation, attemptKey, hookTokens, offered, startedAt, targetDeploymentId } = input;
    const { inbox } = this.input;
    let candidateRunId = input.candidateRunId;
    const attemptEnded = createLocalCancelController();
    try {
      const takenOver = inbox
        .whenTakenOver(attemptEnded.signal)
        .then((): AttemptSettlement => ({ kind: "taken-over" }));
      let watch: RunWatch | undefined;
      let deadline: Promise<AttemptSettlement> | undefined;
      while (true) {
        const skipOfferedTakeover = offered ? { attemptKey, runId: candidateRunId } : undefined;
        if (inbox.takenOver) return await this.handOver(attemptKey, skipOfferedTakeover);
        const needsDeadline =
          input.requiresBootDeadline ||
          inbox.hasPending() ||
          inbox.claimedTokens.length < hookTokens.length;
        if (watch === undefined && deadline === undefined && needsDeadline) {
          const remaining = startedAt + HANDOFF_BOOT_DEADLINE_MS - Date.now();
          deadline = sleep(Math.max(0, remaining)).then(() => ({ kind: "deadline" }));
        }
        let settled: AttemptSettlement;
        try {
          settled = await Promise.race<AttemptSettlement>([
            takenOver,
            activation.then((verdict) => ({ kind: "verdict", verdict })),
            watch !== undefined
              ? watch.ended.then(() => ({ kind: "candidate-ended" }))
              : (deadline ?? inbox.whenArrival().then(() => ({ kind: "arrival" }))),
          ]);
        } finally {
          watch?.stop();
        }
        if (settled.kind === "taken-over")
          return await this.handOver(attemptKey, skipOfferedTakeover);
        if (settled.kind === "arrival") continue;
        const gaveUpRunId =
          settled.kind === "candidate-ended" ? candidateRunId : verdictRunId(settled);
        const fence = await this.fenceAttempt(attemptKey, gaveUpRunId);
        if (fence.kind === "live") {
          candidateRunId = fence.runId;
          watch = watchRunEnd(candidateRunId);
          continue;
        }
        if (fence.kind === "done" && fence.runId !== verdictRunId(settled)) {
          if (settled.kind !== "verdict" && inbox.takenOver) {
            return await this.handOver(attemptKey, skipOfferedTakeover);
          }
          await this.holdEveryToken(hookTokens);
        }
        const resolvedTargetDeploymentId =
          offered && targetDeploymentId === "unknown"
            ? (findRetainedOfferedDelivery(inbox.peek(), attemptKey, candidateRunId)
                ?.targetDeploymentId ?? targetDeploymentId)
            : targetDeploymentId;
        const retained =
          settled.kind === "verdict"
            ? await this.recover(settled.verdict, {
                attemptKey,
                candidateRunId,
                hookTokens,
                targetDeploymentId: resolvedTargetDeploymentId,
              })
            : this.recoverFromSilentCandidate(settled.kind);
        await this.reportRetained(retained.reason, resolvedTargetDeploymentId, retained.error);
        return { kind: "retained", reason: retained.reason };
      }
    } finally {
      attemptEnded.cancel();
      await disposeHook(activation);
    }
  }

  async adoptTakeover(): Promise<{ readonly kind: "transferred" }> {
    await reportSessionTakenOverOutsideAttemptStep({ sessionId: this.input.sessionId });
    this.ensureAnchor();
    return { kind: "transferred" };
  }

  private async fenceAttempt(attemptKey: string, gaveUpRunId?: string): Promise<AttemptFence> {
    try {
      await claimHandoffLease(attemptKey);
    } catch (error) {
      if (!isHookConflictError(error) || typeof error.conflictingRunId !== "string") throw error;
      const runId = error.conflictingRunId;
      if (runId === gaveUpRunId || (await hasRunEndedStep({ runId })))
        return { kind: "done", runId };
      return { kind: "live", runId };
    }
    return { kind: "won" };
  }

  private async handOver(
    attemptKey: string,
    skipOfferedTakeover?: Pick<OfferedTakeoverTag, "attemptKey" | "runId">,
  ): Promise<{ readonly kind: "transferred" }> {
    const drained = this.input.inbox.drain();
    const payloads =
      skipOfferedTakeover === undefined
        ? drained
        : drained.filter((payload) => !isMatchingOfferedTakeover(payload, skipOfferedTakeover));
    await sendSessionHandover({
      attemptKey,
      payloads,
      sessionId: this.input.sessionId,
    });
    return { kind: "transferred" };
  }

  private async holdEveryToken(hookTokens: readonly string[]): Promise<void> {
    await claimHandoffHooks(this.input.inbox, {
      hookTokens,
      sessionId: this.input.sessionId,
    });
  }

  private recoverFromSilentCandidate(kind: "candidate-ended" | "deadline"): RetainedAttempt {
    const message =
      kind === "deadline"
        ? `The successor run did not report within ${String(HANDOFF_BOOT_DEADLINE_MS / 60_000)} minutes.`
        : "The successor run ended before the handoff settled.";
    return { error: new Error(message), reason: "activation-failed" };
  }

  private async recover(
    verdict: SessionOwnerActivation,
    attempt: {
      readonly attemptKey: string;
      readonly candidateRunId: string;
      readonly hookTokens: readonly string[];
      readonly targetDeploymentId: string;
    },
  ): Promise<RetainedAttempt> {
    const { inbox } = this.input;
    switch (verdict.kind) {
      case "incompatible":
        this.incompatibleTargetDeploymentIds.add(attempt.targetDeploymentId);
        if (verdict.payloads.length > 0) inbox.restore(verdict.payloads);
        return { reason: "checkpoint-incompatible" };
      case "failed":
        if (verdict.claimedHooks === true) {
          await claimHandoffHooks(inbox, {
            attemptKey: attempt.attemptKey,
            hookTokens: attempt.hookTokens,
            sessionId: this.input.sessionId,
          });
          abandonHandoverIfRunEnds(inbox, {
            attemptKey: attempt.attemptKey,
            sourceRunId: verdict.runId ?? attempt.candidateRunId,
          });
        }
        if (verdict.payloads.length > 0) inbox.restore(verdict.payloads);
        return { error: verdict.error, reason: "activation-failed" };
    }
  }

  private ensureAnchor(): void {
    if (!this.input.isInitialOwner || this.anchor !== undefined) return;
    this.anchor = createHook<WorkflowEntryResult>({
      token: sessionAnchorToken(this.input.sessionId),
    });
  }

  async awaitAnchoredResult(): Promise<WorkflowEntryResult> {
    if (this.anchor === undefined) throw new Error("Session anchor was never claimed.");
    try {
      return await this.anchor;
    } finally {
      await this.disposeAnchor();
    }
  }

  private async disposeStaleActivations(): Promise<void> {
    const stale = this.staleActivations.splice(0);
    if (stale.length > 0) await Promise.allSettled(stale.map((hook) => disposeHook(hook)));
  }

  async disposeAnchor(): Promise<void> {
    const anchor = this.anchor;
    this.anchor = undefined;
    const offer = this.openOffer;
    this.openOffer = undefined;
    const stale = this.staleActivations.splice(0);
    const disposals: Promise<void>[] = stale.map((hook) => disposeHook(hook));
    if (anchor !== undefined) disposals.push(disposeHook(anchor));
    if (offer !== undefined) disposals.push(disposeHook(offer.activation));
    if (disposals.length > 0) await Promise.allSettled(disposals);
  }

  private async reportRetained(
    reason: "activation-failed" | "checkpoint-incompatible",
    targetDeploymentId: string,
    error?: unknown,
  ): Promise<void> {
    const message =
      isObject(error) && typeof error.message === "string" ? error.message : undefined;
    await reportSessionHandoffRetainedStep({
      error: message,
      reason,
      sessionId: this.input.sessionId,
      sourceDeploymentId: this.input.deploymentId,
      targetDeploymentId,
    });
  }
}
