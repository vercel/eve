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
  withoutHandoffPortal,
  type HandoffPortalDescriptor,
  type HandoffPortalHookHandle,
  type SessionHandoffStart,
  type WorkflowEntryResult,
} from "#execution/session/entry-input.js";
import {
  abortHandoffPortalStep,
  abortHandoffPortalsStep,
  deliverHandoffPortalStep,
  hasRunEndedStep,
  reportHandoverPartStuckStep,
  reportSessionHandoffRetainedStep,
  reportSessionTakenOverOutsideAttemptStep,
  sendSessionHandoverPartStep,
  startSuccessorStep,
} from "#hosts/workflow/session/handoff-steps.js";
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
  readonly disposePortalHook?: () => Promise<void>;
  readonly inbox: SessionInboxHandle;
  readonly isInitialOwner: boolean;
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
const PORTAL_ABORT_RETRY_DELAY_MS = 10_000;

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

export class SessionHandoff {
  private readonly input: SessionHandoffInput;
  private anchor: Hook<WorkflowEntryResult> | undefined;
  private portalHookDispose: (() => Promise<void>) | undefined;
  private preparedActivation:
    | { readonly attempt: number; readonly hook: Hook<SessionOwnerActivation> }
    | undefined;
  private readonly unusedPortals: HandoffPortalHookHandle[] = [];
  private readonly incompatibleTargetDeploymentIds = new Set<string>();
  private attempts = 0;
  private worldUnsupported = false;

  constructor(input: SessionHandoffInput) {
    this.input = input;
    this.portalHookDispose = input.disposePortalHook;
  }

  prepareWhenIdle(): void {
    void this.disposePortalHook().catch(() => {});
    if (this.worldUnsupported) return;
    this.ensureAnchor();
    if (this.preparedActivation === undefined) {
      const ownerRunId = getWorkflowMetadata().workflowRunId;
      const attempt = this.attempts;
      this.preparedActivation = {
        attempt,
        hook: createHook<SessionOwnerActivation>({
          token: `${ownerRunId}:handoff:${String(attempt)}`,
        }),
      };
    }
  }

  takeUnusedPortals(): HandoffPortalHookHandle[] {
    return this.unusedPortals.splice(0);
  }

  async abortUnusedPortals(extra?: readonly HandoffPortalHookHandle[]): Promise<void> {
    const portals = [...this.unusedPortals.splice(0), ...(extra ?? [])];
    if (portals.length === 0) return;
    await abortHandoffPortalsStep({ portals }).catch(() => {});
  }

  async tryTransfer(
    selection: TurnSelection,
    state: SessionTransferState,
    extraAbortPortals?: readonly HandoffPortalHookHandle[],
  ): Promise<SessionTransferOutcome> {
    const portal = selection.delivery.handoffPortal;
    const delivery = withoutHandoffPortal(selection.delivery);
    const retain = (reason: SessionRetainedReason): SessionTransferOutcome => {
      if (extraAbortPortals !== undefined && extraAbortPortals.length > 0) {
        this.unusedPortals.push(...extraAbortPortals);
      }
      if (portal !== undefined) this.unusedPortals.push(portal.hook);
      return { kind: "retained", reason };
    };
    const targetDeploymentId = readAcceptedDeploymentId(delivery);
    if (targetDeploymentId === undefined) return retain("missing-deployment");
    if (targetDeploymentId === this.input.deploymentId) return retain("same-deployment");
    if (this.incompatibleTargetDeploymentIds.has(targetDeploymentId))
      return retain("known-incompatible");
    if (!selection.handoffEligible) return retain("busy");
    return await this.transfer(state, targetDeploymentId, { delivery }, portal, extraAbortPortals);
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
    portal?: HandoffPortalDescriptor,
    extraAbortPortals?: readonly HandoffPortalHookHandle[],
  ): Promise<SessionTransferOutcome> {
    const { inbox } = this.input;
    const retainUnusedPortal = (reason: SessionRetainedReason): SessionTransferOutcome => {
      if (extraAbortPortals !== undefined && extraAbortPortals.length > 0) {
        this.unusedPortals.push(...extraAbortPortals);
      }
      if (portal !== undefined) this.unusedPortals.push(portal.hook);
      return { kind: "retained", reason };
    };
    if (this.worldUnsupported) return retainUnusedPortal("unsupported-world");
    if (inbox.awaitingHandover) return retainUnusedPortal("busy");
    if (!isSessionStateIdleForHandoff(state)) return retainUnusedPortal("not-idle");
    const ownerRunId = getWorkflowMetadata().workflowRunId;
    const prepared = this.preparedActivation;
    this.preparedActivation = undefined;
    let attempt: number;
    let activation: Hook<SessionOwnerActivation>;
    if (prepared !== undefined && prepared.attempt === this.attempts) {
      attempt = this.attempts++;
      activation = prepared.hook;
    } else {
      if (prepared !== undefined) await disposeHook(prepared.hook);
      attempt = this.attempts++;
      activation = createHook<SessionOwnerActivation>({
        token: `${ownerRunId}:handoff:${String(attempt)}`,
      });
    }
    const attemptKey = `${ownerRunId}:${String(attempt)}`;
    const hookTokens = inbox.claimedTokens;
    this.ensureAnchor();
    const attemptEnded = createLocalCancelController();
    const startedAt = Date.now();
    try {
      const checkpoint: SessionCheckpoint = {
        ...this.input.checkpoint,
        ...state,
        version: SESSION_CHECKPOINT_VERSION,
      };
      const portalMatches =
        portal !== undefined &&
        portal.hook.resumeContext.deploymentId === targetDeploymentId &&
        portal.retention === this.input.checkpoint.retention;
      const pendingExtraAborts =
        extraAbortPortals !== undefined && extraAbortPortals.length > 0
          ? extraAbortPortals
          : undefined;
      let candidateRunId: string | undefined;
      let usedPortal = false;
      let portalUnconfirmed = false;
      let watch: RunWatch | undefined;
      if (portalMatches) {
        try {
          const delivered = await deliverHandoffPortalStep({
            ...start,
            ...(pendingExtraAborts !== undefined && { abortPortals: pendingExtraAborts }),
            activationToken: activation.token,
            anchorRunId: this.input.sessionId,
            attemptKey,
            checkpoint,
            hookTokens,
            portal: portal.hook,
            sessionWritable: this.input.sessionWritable,
            sourceRunId: ownerRunId,
          });
          if (delivered.kind === "not-idle") return retainUnusedPortal("not-idle");
          if (delivered.kind === "delivered") {
            candidateRunId = delivered.runId;
            usedPortal = true;
          }
        } catch {
          if (pendingExtraAborts !== undefined) this.unusedPortals.push(...pendingExtraAborts);
          await abortHandoffPortalStep({ portal: portal.hook }).catch(() => {});
          candidateRunId = portal.hook.runId;
          usedPortal = true;
          portalUnconfirmed = true;
          watch = watchRunEnd(candidateRunId);
        }
      }
      if (candidateRunId === undefined) {
        try {
          const started = await startSuccessorStep({
            ...start,
            ...(portal !== undefined && { abortPortal: portal.hook }),
            ...(!portalMatches &&
              pendingExtraAborts !== undefined && { abortPortals: pendingExtraAborts }),
            activationToken: activation.token,
            anchorRunId: this.input.sessionId,
            attemptKey,
            checkpoint,
            hookTokens,
            sessionWritable: this.input.sessionWritable,
            sourceRunId: ownerRunId,
            targetDeploymentId,
          });
          if (started.kind === "not-idle") return { kind: "retained", reason: "not-idle" };
          if (started.kind === "unsupported") {
            this.worldUnsupported = true;
            return { kind: "retained", reason: "unsupported-world" };
          }
          candidateRunId = started.runId;
        } catch (error) {
          if (!portalMatches && pendingExtraAborts !== undefined) {
            this.unusedPortals.push(...pendingExtraAborts);
          }
          const fence = await this.fenceAttempt(attemptKey);
          if (fence.kind !== "live") {
            if (fence.kind === "done") await this.holdEveryToken(hookTokens);
            await this.reportRetained("activation-failed", targetDeploymentId, error);
            return { kind: "retained", reason: "activation-failed" };
          }
          candidateRunId = fence.runId;
        }
      }
      const takenOver = inbox
        .whenTakenOver(attemptEnded.signal)
        .then((): AttemptSettlement => ({ kind: "taken-over" }));
      let deadline: Promise<AttemptSettlement> | undefined;
      while (true) {
        if (inbox.takenOver) return await this.handOver(attemptKey);
        const needsDeadline =
          !inbox.takenOver &&
          (portalUnconfirmed ||
            inbox.hasPending() ||
            inbox.claimedTokens.length < hookTokens.length);
        if (deadline === undefined && needsDeadline && (watch === undefined || portalUnconfirmed)) {
          const remaining = startedAt + HANDOFF_BOOT_DEADLINE_MS - Date.now();
          deadline = sleep(Math.max(0, remaining)).then(() => ({ kind: "deadline" }));
        }
        const racers: Promise<AttemptSettlement>[] = [
          takenOver,
          activation.then((verdict) => ({ kind: "verdict", verdict })),
        ];
        if (watch !== undefined) racers.push(watch.ended.then(() => ({ kind: "candidate-ended" })));
        if (deadline !== undefined && (watch === undefined || portalUnconfirmed))
          racers.push(deadline);
        else if (watch === undefined)
          racers.push(inbox.whenArrival().then(() => ({ kind: "arrival" })));
        let settled: AttemptSettlement;
        try {
          settled = await Promise.race<AttemptSettlement>(racers);
        } finally {
          watch?.stop();
          watch = undefined;
        }
        if (settled.kind === "taken-over") return await this.handOver(attemptKey);
        if (settled.kind === "arrival") continue;
        if (settled.kind === "deadline") deadline = undefined;
        if (usedPortal) {
          if (settled.kind === "deadline") {
            let abortFailed = false;
            if (portalUnconfirmed && portal !== undefined) {
              const aborted = await abortHandoffPortalStep({ portal: portal.hook }).then(
                () => true,
                () => false,
              );
              if (aborted) portalUnconfirmed = false;
              else abortFailed = true;
            }
            if (!(await hasRunEndedStep({ runId: candidateRunId }))) {
              if (abortFailed) {
                deadline = sleep(PORTAL_ABORT_RETRY_DELAY_MS).then(() => ({ kind: "deadline" }));
              }
              watch = watchRunEnd(candidateRunId);
              continue;
            }
            await this.holdEveryToken(hookTokens);
          } else if (settled.kind === "candidate-ended") {
            await this.holdEveryToken(hookTokens);
          }
        } else {
          const gaveUpRunId =
            settled.kind === "candidate-ended" ? candidateRunId : verdictRunId(settled);
          const fence = await this.fenceAttempt(attemptKey, gaveUpRunId);
          if (fence.kind === "live") {
            candidateRunId = fence.runId;
            watch = watchRunEnd(candidateRunId);
            continue;
          }
          if (fence.kind === "done" && fence.runId !== verdictRunId(settled))
            await this.holdEveryToken(hookTokens);
        }
        const retained =
          settled.kind === "verdict"
            ? await this.recover(settled.verdict, {
                attemptKey,
                candidateRunId,
                hookTokens,
                targetDeploymentId,
              })
            : this.recoverFromSilentCandidate(settled.kind);
        await this.reportRetained(retained.reason, targetDeploymentId, retained.error);
        return { kind: "retained", reason: retained.reason };
      }
    } finally {
      attemptEnded.abort();
      await disposeHook(activation);
    }
  }

  async adoptTakeover(): Promise<{ readonly kind: "transferred" }> {
    await Promise.allSettled([this.disposePreparedActivation(), this.disposePortalHook()]);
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

  private async handOver(attemptKey: string): Promise<{ readonly kind: "transferred" }> {
    await sendSessionHandover({
      attemptKey,
      payloads: this.input.inbox.drain(),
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

  private async disposePreparedActivation(): Promise<void> {
    const prepared = this.preparedActivation;
    this.preparedActivation = undefined;
    if (prepared !== undefined) await disposeHook(prepared.hook);
  }

  private async disposePortalHook(): Promise<void> {
    const dispose = this.portalHookDispose;
    this.portalHookDispose = undefined;
    if (dispose !== undefined) await dispose();
  }

  async awaitAnchoredResult(): Promise<WorkflowEntryResult> {
    await Promise.allSettled([this.disposePreparedActivation(), this.disposePortalHook()]);
    if (this.anchor === undefined) throw new Error("Session anchor was never claimed.");
    try {
      return await this.anchor;
    } finally {
      await this.disposeAnchor();
    }
  }

  async disposeAnchor(): Promise<void> {
    const anchor = this.anchor;
    this.anchor = undefined;
    const results = await Promise.allSettled([
      this.disposePreparedActivation(),
      this.disposePortalHook(),
      anchor === undefined ? Promise.resolve() : disposeHook(anchor),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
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
