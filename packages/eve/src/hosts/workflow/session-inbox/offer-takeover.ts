import { HookConflictError, HookNotFoundError, WorkflowStartError } from "@workflow/errors";
import type { World } from "@workflow/world";

import { migrateSessionCheckpoint } from "#backcompat/checkpoints/checkpoint-migrations.js";
import { DELIVERY_IDEMPOTENCY_WINDOW } from "#channel/delivery-idempotency.js";
import type { SessionCommand } from "#channel/types.js";
import { createLogger } from "#context/logging.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_HANDOFF_OFFER_ATTRIBUTE,
  EVE_PREWARM_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { createLocalCancelController } from "#execution/session-inbox/inbox.js";
import {
  decodeSessionInboxPayload,
  withoutOfferedTakeover,
} from "#execution/session-inbox/protocol.js";
import {
  SESSION_HANDOFF_VERSION,
  type HandoffWorkflowEntryInput,
} from "#execution/session/entry-input.js";
import { isBetweenTurns, storedProjection } from "#harness/session-machine/view.js";
import { resumeHook, type Hook, type Run } from "#hosts/workflow/runtime/runtime.js";
import { startWorkflowOnDeployment } from "#hosts/workflow/runtime/start-claim.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import {
  holdsEveryAddress,
  supportsOfferedTakeoverWorld,
} from "#hosts/workflow/session-inbox/runnable-owner.js";
import {
  handoffLeaseToken,
  OFFER_TIMEOUT,
  raceDeadline,
  readLatestHandoffOffer,
  validatePreparedCheckpoint,
} from "#hosts/workflow/session/handoff-offer.js";
import { isObject } from "#shared/guards.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

export { supportsOfferedTakeoverWorld };

const log = createLogger("execution.offer-takeover");

export const OFFER_LOAD_TIMEOUT_MS = 1_000;

const SUPERVISION_RETRY_DELAYS_MS = [50, 150] as const;

export type OfferEligibleCommand = Extract<SessionCommand, { readonly kind: "send" }>;

export type OfferedTakeoverResult =
  | {
      readonly kind: "offered";
      readonly ownerRunId: string;
      readonly sessionId: string;
    }
  | {
      readonly kind: "conflict";
    };

export interface TryOfferedTakeoverInput {
  readonly command: OfferEligibleCommand;
  readonly currentDeploymentId: string;
  readonly holder: Hook;
  readonly knownSessionId?: string;
  readonly world: World;
}

export function isOfferTakeoverPayload(payload: unknown): payload is OfferEligibleCommand {
  if (!isObject(payload) || payload.kind !== "send") return false;
  if (payload.caller !== undefined || payload.reply === true) return false;
  if (!isObject(payload.payload)) return false;
  const answers = payload.payload.answers;
  if (Array.isArray(answers) && answers.length > 0) return false;
  return true;
}

export function isOfferTakeoverEligible(
  world: Pick<World, "capabilities">,
  holder: Pick<Hook, "resumeContext">,
  payload: unknown,
  currentDeploymentId: string | undefined,
): payload is OfferEligibleCommand {
  return (
    currentDeploymentId !== undefined &&
    currentDeploymentId.length > 0 &&
    currentDeploymentId !== "latest" &&
    supportsOfferedTakeoverWorld(world) &&
    holder.resumeContext?.deploymentId !== undefined &&
    holder.resumeContext.deploymentId !== currentDeploymentId &&
    isOfferTakeoverPayload(payload) &&
    payload.delivery?.acceptedDeploymentId === currentDeploymentId
  );
}

export async function tryOfferedTakeover(
  input: TryOfferedTakeoverInput,
): Promise<OfferedTakeoverResult | undefined> {
  const { command, currentDeploymentId, holder, knownSessionId, world } = input;
  const oldDeploymentId = holder.resumeContext?.deploymentId;
  if (oldDeploymentId === undefined || oldDeploymentId === currentDeploymentId) return undefined;

  const deadline = Date.now() + OFFER_LOAD_TIMEOUT_MS;
  const loadCancel = createLocalCancelController();
  const offerPromise = readLatestHandoffOffer(world, {
    deploymentId: oldDeploymentId,
    runId: holder.runId,
    signal: loadCancel.signal,
    timeoutMs: OFFER_LOAD_TIMEOUT_MS,
  });
  const [oldRun, recentEvents] = await Promise.all([
    raceDeadline(
      world.runs.get(holder.runId, { resolveData: "none" }).catch(() => undefined),
      deadline,
    ),
    raceDeadline(
      world.events
        .list({
          pagination: { limit: 20, sortOrder: "desc" },
          resolveData: "none",
          runId: holder.runId,
        })
        .catch(() => undefined),
      deadline,
    ),
  ]);
  if (
    oldRun === undefined ||
    oldRun === OFFER_TIMEOUT ||
    oldRun.status !== "running" ||
    oldRun.attributes[EVE_HANDOFF_OFFER_ATTRIBUTE] !== "1" ||
    recentEvents === undefined ||
    recentEvents === OFFER_TIMEOUT ||
    !hasFreshCompletedOfferEvent(recentEvents.data)
  ) {
    loadCancel.cancel();
    void offerPromise.catch(() => {});
    return undefined;
  }

  const offer = await offerPromise;
  if (offer === undefined) return undefined;
  if (knownSessionId !== undefined && offer.sessionId !== knownSessionId) return undefined;
  if (
    command.idempotencyKey !== undefined &&
    offer.checkpoint.admittedDeliveryKeys.includes(command.idempotencyKey)
  ) {
    return undefined;
  }

  let decoded: ReturnType<typeof decodeSessionInboxPayload>;
  try {
    decoded = decodeSessionInboxPayload(command);
  } catch {
    return undefined;
  }
  if (decoded.kind !== "deliver") return undefined;
  const delivery = withoutOfferedTakeover(decoded);

  const migration = migrateSessionCheckpoint(offer.checkpoint);
  if (migration.kind !== "current") return undefined;
  const checkpoint = migration.checkpoint;

  try {
    const checked = await validatePreparedCheckpoint(checkpoint);
    if (
      checked.kind !== "valid" ||
      checkpoint.sessionState.hasProxyInputRequests === true ||
      !isBetweenTurns(storedProjection(checked.durable.state))
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  if (
    !(await holdsEveryAddress({ hookTokens: offer.hookTokens, runId: holder.runId }, holder.token))
  ) {
    return undefined;
  }

  const nextCheckpoint =
    delivery.idempotencyKey === undefined
      ? checkpoint
      : {
          ...checkpoint,
          admittedDeliveryKeys: [...checkpoint.admittedDeliveryKeys, delivery.idempotencyKey].slice(
            -DELIVERY_IDEMPOTENCY_WINDOW,
          ),
        };
  const workflowInput: HandoffWorkflowEntryInput = {
    activationToken: offer.activationToken,
    attemptKey: offer.attemptKey,
    checkpoint: nextCheckpoint,
    delivery,
    handoffVersion: SESSION_HANDOFF_VERSION,
    hookTokens: offer.hookTokens,
    kind: "handoff",
    leaseClaimedAtStart: true,
    offersSupported: true,
    ownerDeploymentId: currentDeploymentId,
    prevalidated: true,
    sessionId: offer.sessionId,
    sessionWritable: offer.sessionWritable,
    sourceRunId: offer.sourceRunId,
  };

  const stablePhysicalToken = sessionInboxHookToken(sessionCommandHookToken(offer.sessionId));
  const supervisionTarget: Hook | string =
    holder.token === stablePhysicalToken ? holder : stablePhysicalToken;

  let run: Run<unknown>;
  try {
    run = await startWorkflowOnDeployment(
      workflowEntryReference,
      [workflowInput],
      currentDeploymentId,
      {
        attributes: {
          [EVE_SESSION_ATTRIBUTE]: offer.sessionId,
          [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
          [EVE_PREWARM_ATTRIBUTE]: "1",
          [EVE_HANDOFF_OFFER_ATTRIBUTE]: "1",
        },
        ...(checkpoint.retention !== undefined && { experimental_retention: checkpoint.retention }),
        world,
      },
      () => ({
        minRetention: "7d",
        token: handoffLeaseToken(offer.attemptKey),
      }),
    );
  } catch (error) {
    if (HookConflictError.is(error)) return { kind: "conflict" };
    if (WorkflowStartError.is(error)) {
      const tagged: OfferEligibleCommand = {
        ...command,
        offeredTakeover: {
          attemptKey: offer.attemptKey,
          runId: error.runId,
          targetDeploymentId: currentDeploymentId,
        },
      };
      const supervised = await sendSupervisionNotice(supervisionTarget, tagged, {
        allowNotFound: false,
        fallbackToken: stablePhysicalToken,
      });
      return {
        kind: "offered",
        ownerRunId: supervised!.runId,
        sessionId: offer.sessionId,
      };
    }
    log.warn("offered session takeover start failed; falling back to push handoff", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: offer.sessionId,
      sourceRunId: offer.sourceRunId,
    });
    return undefined;
  }

  const tagged: OfferEligibleCommand = {
    ...command,
    offeredTakeover: {
      attemptKey: offer.attemptKey,
      runId: run.runId,
      targetDeploymentId: currentDeploymentId,
    },
  };
  await sendSupervisionNotice(supervisionTarget, tagged, {
    allowNotFound: true,
    fallbackToken: stablePhysicalToken,
  });
  return {
    kind: "offered",
    ownerRunId: run.runId,
    sessionId: offer.sessionId,
  };
}

async function sendSupervisionNotice(
  target: Hook | string,
  tagged: OfferEligibleCommand,
  options: { readonly allowNotFound: boolean; readonly fallbackToken: string },
): Promise<Hook | undefined> {
  let current: Hook | string = target;
  for (let attempt = 0; ; attempt++) {
    try {
      return await resumeHook(current, tagged);
    } catch (error) {
      if (HookNotFoundError.is(error)) {
        if (options.allowNotFound) return undefined;
        if (typeof current !== "string") {
          current = options.fallbackToken;
          attempt -= 1;
          continue;
        }
        throw error;
      }
      const delayMs = SUPERVISION_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function hasFreshCompletedOfferEvent(
  events: readonly {
    readonly correlationId?: string;
    readonly eventData?: unknown;
    readonly eventType: string;
  }[],
): boolean {
  const completedIds = new Set<string>();
  for (const event of events) {
    if (event.eventType === "step_completed" && typeof event.correlationId === "string") {
      completedIds.add(event.correlationId);
    }
  }
  let offerStepId: string | undefined;
  for (const event of events) {
    if (
      (event.eventType === "step_completed" ||
        event.eventType === "step_started" ||
        event.eventType === "step_created") &&
      typeof event.correlationId === "string" &&
      completedIds.has(event.correlationId) &&
      isPublishOfferStepName(event.eventData)
    ) {
      offerStepId = event.correlationId;
      break;
    }
  }
  if (offerStepId === undefined) return false;
  let offerStartIndex = -1;
  for (let index = 0; index < events.length; index++) {
    if (events[index]!.correlationId === offerStepId) {
      offerStartIndex = index;
    }
  }
  if (offerStartIndex < 0) return false;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    if (event.eventType === "hook_received") return false;
    if (
      index > offerStartIndex &&
      (event.eventType === "run_started" ||
        (event.eventType === "step_completed" && event.correlationId !== offerStepId))
    ) {
      break;
    }
  }
  return true;
}

function isPublishOfferStepName(eventData: unknown): boolean {
  return (
    isObject(eventData) &&
    typeof eventData.stepName === "string" &&
    eventData.stepName.endsWith("//publishHandoffOfferStep")
  );
}
