import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionTransferState } from "#execution/session/checkpoint.js";
import {
  applySessionStateDelta,
  type SessionStateDelta,
  type SessionStateValues,
} from "#execution/session/state-delta.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import {
  seedWorldActorFromTransferState,
  type WorldTransferSeedResult,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { isObject } from "#shared/guards.js";

const MAX_SCAN_PAGES = 20;
const SCAN_PAGE_SIZE = 100;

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

async function importAesKey(rawKey: Uint8Array | undefined): Promise<CryptoKey | undefined> {
  if (rawKey === undefined) return undefined;
  return await crypto.subtle.importKey("raw", new Uint8Array(rawKey), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function extractTransferStateFromWorkflowRun(
  world: WorldPort,
  legacyRunId: string,
): Promise<SessionTransferState | undefined> {
  const run = await world.runs.get(legacyRunId, { resolveData: "none" }).catch(() => undefined);
  if (run === undefined) return undefined;

  const rawKey = await world
    .getEncryptionKeyForRun?.(legacyRunId, {
      ...(run.deploymentId !== undefined && { deploymentId: run.deploymentId }),
    })
    .catch(() => undefined);
  const key = await importAesKey(rawKey);
  const { hydrateStepArguments, hydrateStepReturnValue, hydrateWorkflowArguments } =
    await import("@workflow/core/serialization");

  const completedByStepId = new Map<string, { readonly order: number; readonly result: unknown }>();
  const completedOrdered: Array<{
    readonly order: number;
    readonly result: unknown;
    readonly stepId: string;
  }> = [];
  let orderCounter = 0;
  let cursor: string | undefined;

  const applyLaterDeltas = async (
    base: SessionStateValues,
    afterOrder: number,
  ): Promise<SessionStateValues> => {
    // completedOrdered is newest-first (smaller order = newer).
    // Apply strictly newer deltas in chronological order (largest order -> smallest order).
    const newer = completedOrdered
      .filter((entry) => entry.order < afterOrder)
      .sort((a, b) => b.order - a.order);
    let current = base;
    for (const entry of newer) {
      const hydrated = await hydrateStepReturnValue(entry.result, legacyRunId, key).catch(
        () => undefined,
      );
      const delta = readStateDelta(hydrated);
      if (delta !== undefined) {
        current = applySessionStateDelta(current, delta);
      }
    }
    return current;
  };

  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex += 1) {
    const page = await world.events.list({
      pagination: { cursor, limit: SCAN_PAGE_SIZE, sortOrder: "desc" },
      resolveData: "all",
      runId: legacyRunId,
    });

    for (const event of page.data) {
      const order = orderCounter++;
      if (event.eventType === "step_completed" && event.correlationId !== undefined) {
        const result = event.eventData?.result;
        if (result !== undefined && !completedByStepId.has(event.correlationId)) {
          completedByStepId.set(event.correlationId, { order, result });
          completedOrdered.push({ order, result, stepId: event.correlationId });
        }
        continue;
      }

      if (event.eventType === "step_created" && event.correlationId !== undefined) {
        const completed = completedByStepId.get(event.correlationId);
        if (completed === undefined || event.eventData?.input === undefined) continue;
        const args = await hydrateStepArguments(event.eventData.input, legacyRunId, key).catch(
          () => undefined,
        );
        const first = Array.isArray(args) ? args[0] : undefined;
        if (
          isObject(first) &&
          Array.isArray(first.history) &&
          isDurableSessionState(first.sessionState) &&
          isObject(first.serializedContext)
        ) {
          let values: SessionStateValues = {
            history: first.history as HarnessModelMessage[],
            serializedContext: first.serializedContext,
            sessionState: first.sessionState,
          };
          const stepResult = await hydrateStepReturnValue(completed.result, legacyRunId, key).catch(
            () => undefined,
          );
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
        continue;
      }

      if (event.eventType === "run_created" && event.eventData?.input !== undefined) {
        const args = await hydrateWorkflowArguments(event.eventData.input, legacyRunId, key).catch(
          () => undefined,
        );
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
              history: Array.isArray(first.history)
                ? (first.history as HarnessModelMessage[])
                : [],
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
    cursor = page.cursor;
  }

  return undefined;
}

export async function migrateLegacyWorkflowRunToWorld(
  world: WorldPort,
  input: {
    readonly legacyRunId: string;
    readonly queueNamespace?: string;
    readonly targetSessionId: string;
  },
): Promise<WorldTransferSeedResult | undefined> {
  const transferState = await extractTransferStateFromWorkflowRun(world, input.legacyRunId);
  if (transferState === undefined) return undefined;

  const seeded = await seedWorldActorFromTransferState(
    world,
    input.targetSessionId,
    transferState,
    {
      ...(input.queueNamespace !== undefined && { queueNamespace: input.queueNamespace }),
    },
  );

  // Best-effort cancel/retire the old Workflow run so it stops holding hooks.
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
