import { runCoreStep, type CoreSnapshot, type CoreStepResult } from "#execution/core/core-step.js";
import { isBetweenTurns, storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import type { createActorPublisher } from "./actor-publisher.js";
import {
  collectSliceAbortSignal,
  DEFAULT_MAX_STEPS_PER_SLICE,
  finishSliceOutcome,
  resolveCompletedSliceMeta,
  type ActorDriveState,
  type ActorSlicePlan,
} from "./actor-shared.js";
import type { FencedActorConfig } from "./fenced-actor.js";
import { fromPendingDelivery, joinSessionContext, type SessionRecord } from "./session-record.js";

export interface ActorSliceCommit {
  readonly snapshot: CoreSnapshot;
  readonly runnable: boolean;
  readonly wakeAt?: number;
  readonly turnSteps?: SessionRecord["turnSteps"];
  readonly sliceEnd: boolean;
  readonly cancelled?: true;
  readonly forceRelease?: boolean;
}

export function createActorSliceDriver(
  config: Omit<FencedActorConfig, "storage" | "lines">,
  drive: ActorDriveState,
  stream: {
    readonly publisher: ReturnType<typeof createActorPublisher>;
    readonly commit: (entry: ActorSliceCommit) => Promise<void>;
  },
  leaseLost: AbortSignal,
  claimSignal?: AbortSignal,
  priority?: "foreground" | "background",
) {
  const { local } = drive;
  const now = config.now ?? Date.now;
  return {
    async execute(plan: ActorSlicePlan, session: HarnessSession) {
      let open = true;
      const slice = new AbortController();
      local.slice = slice;
      local.steering = new AbortController();
      try {
        const raw = fromPendingDelivery(drive.taken);
        const preserve = config.channelHost?.preserveTurnAuth;
        const auth =
          raw?.auth !== undefined &&
          drive.record.channel !== undefined &&
          preserve !== undefined &&
          !isBetweenTurns(storedProjection(session.state))
            ? (preserve(drive.record.channel, raw.auth, drive.record.auth?.current) ?? raw.auth)
            : raw?.auth;
        const stepInput = raw === undefined || auth === raw.auth ? raw : { ...raw, auth };
        return await runCoreStep({
          abortSignal: collectSliceAbortSignal(drive, plan, leaseLost, claimSignal),
          ...(config.cacheScope !== undefined && { cacheScope: config.cacheScope }),
          capabilities: config.capabilities,
          checkpoint: async (snapshot) => {
            if (!open) return;
            await stream.commit({
              snapshot,
              runnable: true,
              sliceEnd: false,
              turnSteps: drive.record.turnSteps,
            });
          },
          continuations: config.continuations,
          control: plan.control,
          ...(config.defaultSettings !== undefined && {
            defaultSettings: config.defaultSettings,
          }),
          ...(config.eagerToolExecution !== undefined && {
            eagerToolExecution: config.eagerToolExecution,
          }),
          externalUsage: config.externalUsage,
          harness: config.harness,
          hostPorts: config.hostPorts,
          input: stepInput,
          maxSteps: config.maxStepsPerSlice ?? DEFAULT_MAX_STEPS_PER_SLICE,
          now,
          onEvent: (publication, messages) => {
            if (open && local.slice === slice) {
              if (Array.isArray(publication)) {
                for (const fact of publication) {
                  if (fact.type === "turn.started") local.activeTurnId = fact.data.turnId;
                  else if (fact.type === "turn.settled") local.activeTurnId = undefined;
                }
              }
              return stream.publisher.publish(publication, messages);
            }
          },
          priority,
          resolveModel: config.resolveModel,
          serializedContext: joinSessionContext(drive.record),
          session,
          ...(config.sessionUsageLimit !== undefined && {
            sessionUsageLimit: config.sessionUsageLimit,
          }),
          steeringSignal: local.steering.signal,
          stop: plan.stop,
          uploadPolicy: drive.record.activeUploadPolicy,
        });
      } finally {
        open = false;
        if (local.slice === slice) local.slice = local.steering = undefined;
        stream.publisher.closeOpening();
      }
    },
    async complete(plan: ActorSlicePlan, slice: CoreStepResult, shouldHandover?: () => boolean) {
      if (plan.stop === "cancel" || slice.cancelled === true) local.cancelling = false;
      const { after, afterTurnId, latestTurnId, turnSteps } = resolveCompletedSliceMeta(
        drive,
        plan,
        slice.session.state,
        slice.stepsRun,
      );
      local.activeTurnId = afterTurnId;
      const ended = after.view.session.status === "ended";
      const runnable = slice.outcome.kind === "continue";
      const handover = !ended && runnable && shouldHandover?.() === true;
      const stepWake = slice.outcome.kind === "waiting" ? slice.outcome.wakeAt : undefined;
      const wakeAt = handover
        ? now()
        : stepWake !== undefined && slice.idleWakeAt !== undefined
          ? Math.min(stepWake, slice.idleWakeAt)
          : (stepWake ?? slice.idleWakeAt);
      await stream.commit({
        snapshot: slice,
        runnable,
        sliceEnd: true,
        turnSteps,
        wakeAt,
        cancelled: slice.cancelled,
        forceRelease: handover,
      });
      const turn = finishSliceOutcome(
        drive,
        afterTurnId,
        latestTurnId,
        slice.outcome,
        slice.cancelled,
        now(),
      );
      return { ended, handover, turn, wakeAt };
    },
  };
}
