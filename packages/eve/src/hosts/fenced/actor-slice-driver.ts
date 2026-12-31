import { runCoreStep, type CoreSnapshot, type CoreStepResult } from "#execution/core/core-step.js";
import type { HarnessSession } from "#harness/types.js";
import type { createActorPublisher } from "./actor-publisher.js";
import {
  collectSliceAbortSignal,
  DEFAULT_MAX_STEPS_PER_SLICE,
  finishSliceOutcome,
  NO_CANCEL,
  resolveCompletedSliceMeta,
  type ActorDriveState,
  type ActorSlicePlan,
} from "./actor-shared.js";
import type { FencedActorConfig } from "./fenced-actor.js";
import {
  fromPendingDelivery,
  joinSessionContext,
  type ChannelBindingRecord,
  type SessionRecord,
} from "./session-record.js";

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
      const channelMeta = drive.taken?.channelMeta;
      const currentChannel = drive.record.channel;
      const baseSerializedContext = joinSessionContext(drive.record);
      const userStatePatch =
        channelMeta?.userStatePatch !== undefined && drive.taken?.userStatePatch !== undefined
          ? { ...channelMeta.userStatePatch, ...drive.taken.userStatePatch }
          : (drive.taken?.userStatePatch ?? channelMeta?.userStatePatch);
      const serializedContext =
        userStatePatch !== undefined
          ? { ...baseSerializedContext, ...userStatePatch }
          : baseSerializedContext;
      const startsNewTurn = plan.turnId === undefined;
      const stepChannel: ChannelBindingRecord | undefined =
        startsNewTurn &&
        channelMeta !== undefined &&
        (currentChannel === undefined || currentChannel.channelKey === channelMeta.channelKey)
          ? {
              auth:
                drive.taken?.auth === undefined ? (currentChannel?.auth ?? null) : drive.taken.auth,
              channelKey: channelMeta.channelKey,
              ...(channelMeta.continuationToken !== undefined
                ? { continuationToken: channelMeta.continuationToken }
                : currentChannel?.continuationToken !== undefined
                  ? { continuationToken: currentChannel.continuationToken }
                  : {}),
              dispatchedSeq: currentChannel?.dispatchedSeq ?? (drive.record.nextLineSeq ?? 0) - 1,
              state: { ...currentChannel?.state, ...channelMeta.statePatch },
              ...(currentChannel?.turnId !== undefined && { turnId: currentChannel.turnId }),
            }
          : currentChannel;
      const rawInput = fromPendingDelivery(drive.taken);
      const isDirectReply = rawInput?.deliveries?.some((d) => d.reply === true) === true;
      const stepInput =
        rawInput !== undefined &&
        rawInput.message !== undefined &&
        !isDirectReply &&
        config.importPendingHistory !== undefined
          ? config.importPendingHistory(session.state, rawInput)
          : rawInput;
      const carriesImportedHistory =
        !isDirectReply &&
        ((stepInput?.history?.length ?? 0) > 0 ||
          stepInput?.deliveries?.some((d) => (d.history?.length ?? 0) > 0) === true);
      const stepSession: HarnessSession =
        stepInput?.message !== undefined &&
        carriesImportedHistory &&
        session.state !== undefined &&
        "eve.session.pendingHistory" in session.state
          ? (() => {
              const { "eve.session.pendingHistory": _consumed, ...restState } = session.state;
              return { ...session, state: restState };
            })()
          : session;
      local.activeControl = plan.control;
      if (plan.preSteered === true) local.steering.abort();
      try {
        return await runCoreStep({
          abortSignal: collectSliceAbortSignal(drive, plan, leaseLost, claimSignal),
          ...(config.agentIdentity !== undefined && { agentIdentity: config.agentIdentity }),
          ...(config.cacheScope !== undefined && { cacheScope: config.cacheScope }),
          cancelDeliveryId: () => local.cancelDeliveryId,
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
          ...(config.hitl !== undefined && { hitl: config.hitl }),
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
          ...(stepChannel !== undefined &&
            stepChannel.retired !== true &&
            config.channelHost?.seedStepContext !== undefined && {
              seedContext: (ctx) =>
                config.channelHost!.seedStepContext!(ctx, {
                  binding: stepChannel,
                  drive,
                  sessionId: drive.record.sessionId,
                }),
            }),
          serializedContext,
          session: stepSession,
          ...(config.sessionUsageLimit !== undefined && {
            sessionUsageLimit: config.sessionUsageLimit,
          }),
          steeringSignal: local.steering.signal,
          stop: plan.stop,
          uploadPolicy: drive.record.activeUploadPolicy,
        });
      } finally {
        open = false;
        if (local.slice === slice) {
          local.slice = local.steering = local.activeControl = undefined;
        }
        stream.publisher.closeOpening();
      }
    },
    async complete(plan: ActorSlicePlan, slice: CoreStepResult, shouldHandover?: () => boolean) {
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
      if (
        plan.stop === "cancel" ||
        slice.cancelled === true ||
        (afterTurnId === undefined &&
          (plan.turnId !== undefined || slice.outcome.kind === "settled")) ||
        (local.cancelling.kind === "turn" && local.cancelling.turnId !== afterTurnId)
      ) {
        local.cancelling = NO_CANCEL;
        local.cancelDeliveryId = undefined;
      }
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
