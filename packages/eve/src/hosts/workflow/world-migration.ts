import { createLogger } from "#context/logging.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionTransferState } from "#execution/session/checkpoint.js";
import {
  applySessionStateDelta,
  type SessionStateDelta,
  type SessionStateValues,
} from "#execution/session/state-delta.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { resumeHook, setWorld } from "#hosts/workflow/runtime/runtime.js";
import {
  seedWorldActorFromTransferState,
  type WorldTransferSeedResult,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { isObject } from "#shared/guards.js";

const log = createLogger("execution.world-migration");

const MAX_SCAN_PAGES = 30;
const SCAN_PAGE_SIZE = 100;

const PASSIVE_REVIVERS: Record<string, (value: unknown) => unknown> = {
  AbortController: () => undefined,
  AbortSignal: () => undefined,
  ReadableStream: () => undefined,
  WritableStream: () => undefined,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDurableSessionState(value: unknown): value is DurableSessionState {
  return (
    isObject(value) &&
    typeof value.sessionId === "string" &&
    typeof value.continuationToken === "string" &&
    isObject(value.snapshot) &&
    isObject(value.snapshot.session)
  );
}

function readStateDelta(value: unknown): SessionStateDelta | undefined {
  if (!isObject(value) || !isObject(value.stateDelta)) return undefined;
  return value.stateDelta as SessionStateDelta;
}

function extractFirstStepArg(hydrated: unknown): unknown {
  if (Array.isArray(hydrated)) return hydrated[0];
  if (isObject(hydrated) && Array.isArray(hydrated.args)) return hydrated.args[0];
  return undefined;
}

function extractStepStateValues(first: unknown): SessionStateValues | undefined {
  if (
    !isObject(first) ||
    !Array.isArray(first.history) ||
    !isDurableSessionState(first.sessionState) ||
    !isObject(first.serializedContext)
  ) {
    return undefined;
  }
  return {
    history: first.history as HarnessModelMessage[],
    serializedContext: first.serializedContext,
    sessionState: first.sessionState,
  };
}

export async function extractTransferStateFromWorkflowRun(
  world: WorldPort,
  legacyRunId: string,
  options?: { readonly requireIdle?: boolean },
): Promise<SessionTransferState | undefined> {
  let runError: string | undefined;
  const run = await world.runs.get(legacyRunId, { resolveData: "none" }).catch((error: unknown) => {
    runError = errorMessage(error);
    return undefined;
  });
  if (run === undefined) {
    log.warn("legacy workflow migration bailed: run lookup failed", {
      ...(runError !== undefined && { err: runError }),
      legacyRunId,
    });
    return undefined;
  }

  let keyError: string | undefined;
  const rawKey = await world
    .getEncryptionKeyForRun?.(legacyRunId, {
      ...(run.deploymentId !== undefined && { deploymentId: run.deploymentId }),
    })
    .catch((error: unknown) => {
      keyError = errorMessage(error);
      return undefined;
    });
  if (keyError !== undefined) {
    log.warn("legacy workflow migration: encryption key lookup failed", {
      deploymentId: run.deploymentId,
      err: keyError,
      legacyRunId,
    });
  }

  const {
    deriveRunPayloadKeys,
    hydrateStepArguments,
    hydrateStepReturnValue,
    hydrateWorkflowArguments,
  } = await import("@workflow/core/serialization");
  const key = rawKey !== undefined ? await deriveRunPayloadKeys(rawKey) : undefined;

  const completedByStepId = new Map<string, { readonly order: number; readonly result: unknown }>();
  const terminalStepIds = new Set<string>();
  const completedOrdered: Array<{
    readonly order: number;
    readonly result: unknown;
    readonly stepId: string;
  }> = [];
  const eventTypesSeen = new Set<string>();
  let eventsScanned = 0;
  let pagesScanned = 0;
  let stepInputEventsSeen = 0;
  let hydrationErrorCount = 0;
  let lastHydrationError: string | undefined;
  let hitPageLimit = false;
  let fallbackSnapshot: { readonly order: number; readonly values: SessionStateValues } | undefined;
  let orderCounter = 0;
  let cursor: string | undefined;

  const recordHydrationError = (error: unknown): void => {
    hydrationErrorCount += 1;
    lastHydrationError ??= errorMessage(error);
  };

  const applyLaterDeltas = async (
    base: SessionStateValues,
    afterOrder: number,
  ): Promise<SessionStateValues> => {
    const newer = completedOrdered
      .filter((entry) => entry.order < afterOrder)
      .sort((a, b) => b.order - a.order);
    let current = base;
    for (const entry of newer) {
      const hydrated = await hydrateStepReturnValue(
        entry.result,
        legacyRunId,
        key,
        globalThis,
        PASSIVE_REVIVERS,
      ).catch((error: unknown) => {
        recordHydrationError(error);
        return undefined;
      });
      const delta = readStateDelta(hydrated);
      if (delta !== undefined) {
        current = applySessionStateDelta(current, delta);
      }
    }
    return current;
  };

  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex += 1) {
    let page: Awaited<ReturnType<WorldPort["events"]["list"]>>;
    try {
      page = await world.events.list({
        pagination: { cursor, limit: SCAN_PAGE_SIZE, sortOrder: "desc" },
        resolveData: "all",
        runId: legacyRunId,
      });
    } catch (error) {
      log.warn("legacy workflow migration bailed: events.list failed", {
        deploymentId: run.deploymentId,
        err: errorMessage(error),
        eventsScanned,
        eventTypesSeen: [...eventTypesSeen],
        hasKey: key !== undefined,
        legacyRunId,
        pagesScanned,
      });
      return undefined;
    }
    pagesScanned += 1;

    for (const event of page.data) {
      eventsScanned += 1;
      eventTypesSeen.add(event.eventType);
      const order = orderCounter++;
      if (event.eventType === "step_completed" && event.correlationId !== undefined) {
        terminalStepIds.add(event.correlationId);
        const result = event.eventData?.result;
        if (result !== undefined && !completedByStepId.has(event.correlationId)) {
          completedByStepId.set(event.correlationId, { order, result });
          completedOrdered.push({ order, result, stepId: event.correlationId });
        }
        continue;
      }

      if (
        (event.eventType === "step_failed" || event.eventType === "step_cancelled") &&
        event.correlationId !== undefined
      ) {
        terminalStepIds.add(event.correlationId);
        continue;
      }

      if (
        (event.eventType === "step_created" || event.eventType === "step_started") &&
        event.correlationId !== undefined &&
        options?.requireIdle === true &&
        !terminalStepIds.has(event.correlationId)
      ) {
        log.warn("legacy workflow migration bailed: active step still in flight", {
          correlationId: event.correlationId,
          deploymentId: run.deploymentId,
          legacyRunId,
        });
        return undefined;
      }

      if (
        (event.eventType === "step_created" || event.eventType === "step_started") &&
        event.correlationId !== undefined &&
        event.eventData?.input !== undefined
      ) {
        stepInputEventsSeen += 1;
        const hydrated = await hydrateStepArguments(
          event.eventData.input,
          legacyRunId,
          key,
          [],
          globalThis,
          PASSIVE_REVIVERS,
        ).catch((error: unknown) => {
          recordHydrationError(error);
          return undefined;
        });
        const stepValues = extractStepStateValues(extractFirstStepArg(hydrated));
        if (stepValues === undefined) continue;

        const completed = completedByStepId.get(event.correlationId);
        if (completed === undefined) {
          fallbackSnapshot ??= { order, values: stepValues };
          continue;
        }

        let values = stepValues;
        const stepResult = await hydrateStepReturnValue(
          completed.result,
          legacyRunId,
          key,
          globalThis,
          PASSIVE_REVIVERS,
        ).catch((error: unknown) => {
          recordHydrationError(error);
          return undefined;
        });
        const stepDelta = readStateDelta(stepResult);
        if (stepDelta !== undefined) {
          values = applySessionStateDelta(values, stepDelta);
        }
        values = await applyLaterDeltas(values, completed.order);
        return {
          admittedDeliveryKeys: [],
          history: values.history,
          serializedContext: values.serializedContext,
          sessionState: values.sessionState,
        };
      }

      if (event.eventType === "run_created" && event.eventData?.input !== undefined) {
        const args = await hydrateWorkflowArguments(
          event.eventData.input,
          legacyRunId,
          key,
          globalThis,
          PASSIVE_REVIVERS,
        ).catch((error: unknown) => {
          recordHydrationError(error);
          return undefined;
        });
        const first = Array.isArray(args) ? args[0] : undefined;
        if (!isObject(first)) continue;

        if (
          first.kind === "handoff" &&
          isObject(first.checkpoint) &&
          isDurableSessionState(first.checkpoint.sessionState) &&
          Array.isArray(first.checkpoint.history) &&
          isObject(first.checkpoint.serializedContext)
        ) {
          const values = await applyLaterDeltas(
            {
              history: first.checkpoint.history as HarnessModelMessage[],
              serializedContext: first.checkpoint.serializedContext,
              sessionState: first.checkpoint.sessionState,
            },
            order,
          );
          const admittedDeliveryKeys = Array.isArray(first.checkpoint.admittedDeliveryKeys)
            ? first.checkpoint.admittedDeliveryKeys.filter(
                (entry): entry is string => typeof entry === "string",
              )
            : [];
          return {
            admittedDeliveryKeys,
            history: values.history,
            serializedContext: values.serializedContext,
            sessionState: values.sessionState,
          };
        }

        if (
          first.kind === "initial" &&
          isDurableSessionState(first.sessionState) &&
          isObject(first.serializedContext)
        ) {
          const values = await applyLaterDeltas(
            {
              history: Array.isArray(first.history) ? (first.history as HarnessModelMessage[]) : [],
              serializedContext: first.serializedContext,
              sessionState: first.sessionState,
            },
            order,
          );
          return {
            admittedDeliveryKeys: [],
            history: values.history,
            serializedContext: values.serializedContext,
            sessionState: values.sessionState,
          };
        }
      }
    }

    if (!page.hasMore || page.cursor === null) break;
    if (pageIndex === MAX_SCAN_PAGES - 1) {
      hitPageLimit = true;
      break;
    }
    cursor = page.cursor;
  }

  if (fallbackSnapshot !== undefined) {
    const values = await applyLaterDeltas(fallbackSnapshot.values, fallbackSnapshot.order);
    return {
      admittedDeliveryKeys: [],
      history: values.history,
      serializedContext: values.serializedContext,
      sessionState: values.sessionState,
    };
  }

  log.warn("legacy workflow migration bailed: no transferable state found in event log", {
    deploymentId: run.deploymentId,
    ...(lastHydrationError !== undefined && { err: lastHydrationError }),
    eventsScanned,
    eventTypesSeen: [...eventTypesSeen],
    hasKey: key !== undefined,
    hitPageLimit,
    hydrationErrorCount,
    legacyRunId,
    pagesScanned,
    stepInputEventsSeen,
  });
  return undefined;
}

export async function migrateLegacyWorkflowRunToWorld(
  world: WorldPort,
  input: {
    readonly legacyRunId: string;
    readonly queueNamespace?: string;
    readonly requireIdle?: boolean;
    readonly targetSessionId: string;
  },
): Promise<WorldTransferSeedResult | undefined> {
  const transferState = await extractTransferStateFromWorkflowRun(world, input.legacyRunId, {
    requireIdle: input.requireIdle ?? true,
  });
  if (transferState === undefined) return undefined;

  let seeded: WorldTransferSeedResult;
  try {
    seeded = await seedWorldActorFromTransferState(world, input.targetSessionId, transferState, {
      ...(input.queueNamespace !== undefined && { queueNamespace: input.queueNamespace }),
    });
  } catch (error) {
    log.warn("legacy workflow migration bailed: seedWorldActorFromTransferState failed", {
      err: errorMessage(error),
      legacyRunId: input.legacyRunId,
      targetSessionId: input.targetSessionId,
    });
    throw error;
  }

  log.info("migrated legacy workflow run directly to WorldActor", {
    legacyRunId: input.legacyRunId,
    status: seeded.status,
    targetSessionId: input.targetSessionId,
    worldRunId: seeded.runId,
  });

  await world.events
    .create(
      input.legacyRunId,
      {
        eventType: "run_cancelled",
        specVersion: world.specVersion ?? 11,
      },
      { inBand: false },
    )
    .catch(() => undefined);

  return seeded;
}

export function installWorkflowHandoffWorld(world: WorldPort): void {
  setWorld(world as never);
}

export async function resumeWorkflowHandoffHook(
  world: WorldPort,
  hookToken: string,
  payload: {
    readonly kind: "handoff-to-world";
    readonly queueNamespace?: string;
    readonly targetSessionId: string;
  },
): Promise<void> {
  setWorld(world as never);
  await resumeHook(hookToken, payload);
}
