import { defineChannel, GET } from "eve/channels";
import type { EveEvalTurn } from "eve/evals";
import { defineHarness, type Harness } from "eve/experimental/harness";

export interface CalibrationCallEntry {
  readonly step: number;
  readonly purpose: "turn" | "compaction";
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  estimatedInputTokens: number | undefined;
  actualInputTokens?: number | undefined;
  runId?: string | undefined;
  failed?: boolean | undefined;
  messageCount: number;
}

export interface CalibrationRequestEntry {
  readonly attempt: number;
  readonly purpose: "turn" | "compaction";
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly messageCount: number;
}

export interface CalibrationCompactEntry {
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly tokens: number;
  readonly fixedTokens: number;
  readonly requested: boolean;
  readonly overflow: boolean;
}

export interface CalibrationRatioEntry {
  readonly step: number;
  readonly modelId: string;
  readonly estimatedInputTokens: number;
  readonly actualInputTokens: number;
  readonly ratio: number;
}

export interface CalibrationSessionTelemetry {
  readonly calls: CalibrationCallEntry[];
  readonly requests: CalibrationRequestEntry[];
  readonly compactions: CalibrationCompactEntry[];
  compactionCount: number;
  readonly actualInputTokens: number[];
  readonly calibrations: CalibrationRatioEntry[];
  readonly warnings: string[];
}

export interface CalibrationHarnessOptions {
  readonly minActualTokensForRatio?: number;
  readonly minEstimateRatio?: number;
  readonly maxEstimateRatio?: number;
  readonly throwOnMissingContextWindow?: boolean;
  readonly failMaxEstimateRatio?: number | false;
  readonly minActualTokensForFailRatio?: number;
}

const DEFAULT_MIN_ACTUAL_TOKENS_FOR_RATIO = 1_000;
const DEFAULT_MIN_ESTIMATE_RATIO = 0.25;
const DEFAULT_MAX_ESTIMATE_RATIO = 3.0;
const DEFAULT_FAIL_MAX_ESTIMATE_RATIO = 5.0;
const DEFAULT_MIN_ACTUAL_TOKENS_FOR_FAIL_RATIO = 2_000;
const MAX_STORED_SESSIONS = 200;

const STANDARD_PROVIDER_MODEL_SLUG =
  /^(?:openai|anthropic|google|xai|mistral|deepseek|cohere|meta|bedrock|vertex)\/[^\s/]+$/iu;

const TELEMETRY_STORE_KEY = Symbol.for("eve.e2e.calibration.telemetry");
const SESSION_META_STORE_KEY = Symbol.for("eve.e2e.calibration.session-meta");

interface ActiveTurnCall {
  readonly entry: CalibrationCallEntry;
  readonly getEstimatedInputTokens: () => Promise<number | undefined>;
}

interface PendingCalibrationFailure {
  readonly message: string;
  readonly runId: string;
}

interface CalibrationSessionMeta {
  readonly abandonedRunIds: Set<string>;
  readonly compactionRunIds: Set<string>;
  activeCompactionCalls: number;
  activeTurnCall: ActiveTurnCall | undefined;
  pendingFailure: PendingCalibrationFailure | undefined;
}

function store(): Map<string, CalibrationSessionTelemetry> {
  const holder = globalThis as Record<symbol, Map<string, CalibrationSessionTelemetry> | undefined>;
  let current = holder[TELEMETRY_STORE_KEY];
  if (current === undefined) {
    current = new Map<string, CalibrationSessionTelemetry>();
    holder[TELEMETRY_STORE_KEY] = current;
  }
  return current;
}

function sessionMetaStore(): Map<string, CalibrationSessionMeta> {
  const holder = globalThis as Record<symbol, Map<string, CalibrationSessionMeta> | undefined>;
  let current = holder[SESSION_META_STORE_KEY];
  if (current === undefined) {
    current = new Map<string, CalibrationSessionMeta>();
    holder[SESSION_META_STORE_KEY] = current;
  }
  return current;
}

function sessionMetaFor(sessionId: string): CalibrationSessionMeta {
  const sessions = sessionMetaStore();
  let meta = sessions.get(sessionId);
  if (meta === undefined) {
    if (sessions.size >= MAX_STORED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    meta = {
      abandonedRunIds: new Set<string>(),
      compactionRunIds: new Set<string>(),
      activeCompactionCalls: 0,
      activeTurnCall: undefined,
      pendingFailure: undefined,
    };
    sessions.set(sessionId, meta);
  }
  return meta;
}

function consumePendingFailure(sessionId: string): string | undefined {
  const meta = sessionMetaStore().get(sessionId);
  if (meta === undefined || meta.pendingFailure === undefined) return undefined;
  const { message } = meta.pendingFailure;
  meta.pendingFailure = undefined;
  return message;
}

function isCompactionRun(sessionId: string, runId: string): boolean {
  const meta = sessionMetaStore().get(sessionId);
  return meta !== undefined && (meta.compactionRunIds.has(runId) || meta.activeCompactionCalls > 0);
}

function emptyTelemetry(): CalibrationSessionTelemetry {
  return {
    calls: [],
    requests: [],
    compactions: [],
    compactionCount: 0,
    actualInputTokens: [],
    calibrations: [],
    warnings: [],
  };
}

function entryFor(sessionId: string): CalibrationSessionTelemetry {
  const sessions = store();
  let entry = sessions.get(sessionId);
  if (entry === undefined) {
    if (sessions.size >= MAX_STORED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    entry = emptyTelemetry();
    sessions.set(sessionId, entry);
  }
  return entry;
}

function findLastCall(
  calls: readonly CalibrationCallEntry[],
  predicate: (entry: CalibrationCallEntry) => boolean,
): CalibrationCallEntry | undefined {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const entry = calls[i];
    if (entry !== undefined && predicate(entry)) return entry;
  }
  return undefined;
}

export function isStandardProviderModelSlug(modelId: string): boolean {
  return STANDARD_PROVIDER_MODEL_SLUG.test(modelId);
}

export function readCalibrationTelemetry(sessionId: string): CalibrationSessionTelemetry {
  return store().get(sessionId) ?? emptyTelemetry();
}

export function clearCalibrationTelemetry(sessionId?: string): void {
  if (sessionId === undefined) {
    store().clear();
    sessionMetaStore().clear();
    return;
  }
  store().delete(sessionId);
  sessionMetaStore().delete(sessionId);
}

export function modelInputTokens(turn: EveEvalTurn): number[] {
  return turn.events.flatMap((event) =>
    event.type === "usage.recorded" &&
    event.data.kind === "model" &&
    event.data.owner !== undefined &&
    "runId" in event.data.owner &&
    typeof event.data.usage.inputTokens === "number"
      ? [event.data.usage.inputTokens]
      : [],
  );
}

/**
 * Shared passive live-model telemetry and calibration observer harness.
 * Records per-step `call`, `request`, `compact`, and event metrics, and checks
 * universal live-model invariants without mutating requests or adding extra calls.
 */
export function createCalibrationHarness(options: CalibrationHarnessOptions = {}): Harness {
  const minActualTokensForRatio =
    options.minActualTokensForRatio ?? DEFAULT_MIN_ACTUAL_TOKENS_FOR_RATIO;
  const minEstimateRatio = options.minEstimateRatio ?? DEFAULT_MIN_ESTIMATE_RATIO;
  const maxEstimateRatio = options.maxEstimateRatio ?? DEFAULT_MAX_ESTIMATE_RATIO;
  const throwOnMissingContextWindow = options.throwOnMissingContextWindow ?? true;
  const failMaxEstimateRatio = options.failMaxEstimateRatio ?? DEFAULT_FAIL_MAX_ESTIMATE_RATIO;
  const minActualTokensForFailRatio =
    options.minActualTokensForFailRatio ?? DEFAULT_MIN_ACTUAL_TOKENS_FOR_FAIL_RATIO;

  return defineHarness({
    call: async (ctx, below) => {
      const estimatedInputTokens = await ctx.getEstimatedInputTokens();
      const telemetry = entryFor(ctx.sessionId);
      const callEntry: CalibrationCallEntry = {
        step: ctx.step,
        purpose: ctx.purpose,
        modelId: ctx.model.id,
        contextWindowTokens: ctx.model.contextWindowTokens,
        maxOutputTokens: ctx.model.maxOutputTokens,
        estimatedInputTokens,
        messageCount: ctx.request.messages.length,
      };
      telemetry.calls.push(callEntry);
      if (
        isStandardProviderModelSlug(ctx.model.id) &&
        ctx.model.contextWindowTokens === undefined
      ) {
        const message =
          `[e2e-calibration] model "${ctx.model.id}" (${ctx.purpose} step ${ctx.step}) ` +
          "lost contextWindowTokens hydration.";
        telemetry.warnings.push(message);
        console.warn(message);
        if (throwOnMissingContextWindow) {
          callEntry.failed = true;
          throw new Error(message);
        }
      }
      const sessionMeta = sessionMetaFor(ctx.sessionId);
      const previousTurnCall = ctx.purpose === "turn" ? sessionMeta.activeTurnCall : undefined;
      if (ctx.purpose === "compaction") {
        sessionMeta.activeCompactionCalls += 1;
      } else {
        sessionMeta.activeTurnCall = {
          entry: callEntry,
          getEstimatedInputTokens: ctx.getEstimatedInputTokens,
        };
      }
      let result: Awaited<ReturnType<typeof below>>;
      try {
        result = await below();
      } catch (error) {
        callEntry.failed = true;
        if (ctx.purpose === "turn") {
          consumePendingFailure(ctx.sessionId);
        }
        throw error;
      } finally {
        if (ctx.purpose === "compaction") {
          sessionMeta.activeCompactionCalls = Math.max(0, sessionMeta.activeCompactionCalls - 1);
        } else {
          sessionMeta.activeTurnCall = previousTurnCall;
        }
      }
      const pendingFailure =
        ctx.purpose === "turn" ? consumePendingFailure(ctx.sessionId) : undefined;
      if (pendingFailure !== undefined) {
        throw new Error(pendingFailure);
      }
      return result;
    },
    next: async (ctx, below) => {
      const pendingFailure = consumePendingFailure(ctx.session.id);
      if (pendingFailure !== undefined) {
        throw new Error(pendingFailure);
      }
      return await below();
    },
    request: async (ctx, below) => {
      const req = await below();
      entryFor(ctx.session.id).requests.push({
        attempt: ctx.attempt,
        purpose: ctx.purpose,
        modelId: ctx.model.id,
        contextWindowTokens: ctx.model.contextWindowTokens,
        maxOutputTokens: ctx.model.maxOutputTokens,
        messageCount: req.messages.length,
      });
      if (ctx.purpose === "turn") {
        const activeTurnCall = sessionMetaStore().get(ctx.session.id)?.activeTurnCall;
        if (activeTurnCall !== undefined) {
          const refreshedEstimate = await activeTurnCall.getEstimatedInputTokens();
          if (typeof refreshedEstimate === "number") {
            activeTurnCall.entry.estimatedInputTokens = refreshedEstimate;
          }
          activeTurnCall.entry.messageCount = req.messages.length;
        }
      }
      return req;
    },
    compact: async (ctx, below) => {
      entryFor(ctx.session.id).compactions.push({
        modelId: ctx.model.id,
        contextWindowTokens: ctx.model.contextWindowTokens,
        maxOutputTokens: ctx.model.maxOutputTokens,
        tokens: ctx.tokens,
        fixedTokens: ctx.fixedTokens,
        requested: ctx.requested,
        overflow: ctx.overflow,
      });
      return await below();
    },
    on: {
      "model.requested"(event, ctx) {
        if ("changeId" in event.data.owner) {
          sessionMetaFor(ctx.session.id).compactionRunIds.add(event.data.runId);
        }
      },
      "usage.recorded"(event, ctx) {
        if (
          event.data.kind !== "model" ||
          event.data.owner === undefined ||
          !("runId" in event.data.owner) ||
          typeof event.data.usage.inputTokens !== "number"
        ) {
          return;
        }
        const runId = event.data.owner.runId;
        if (sessionMetaStore().get(ctx.session.id)?.abandonedRunIds.has(runId) === true) {
          return;
        }
        const actualInputTokens = event.data.usage.inputTokens;
        const telemetry = entryFor(ctx.session.id);
        if (isCompactionRun(ctx.session.id, runId)) {
          const unpairedCompaction = findLastCall(
            telemetry.calls,
            (entry) =>
              entry.purpose === "compaction" &&
              entry.actualInputTokens === undefined &&
              entry.failed !== true,
          );
          if (unpairedCompaction !== undefined) {
            unpairedCompaction.actualInputTokens = actualInputTokens;
            unpairedCompaction.runId = runId;
          }
          return;
        }
        telemetry.actualInputTokens.push(actualInputTokens);
        const unpaired = findLastCall(
          telemetry.calls,
          (entry) =>
            entry.purpose === "turn" &&
            entry.actualInputTokens === undefined &&
            entry.failed !== true,
        );
        if (unpaired === undefined) return;
        unpaired.actualInputTokens = actualInputTokens;
        unpaired.runId = runId;
        if (
          actualInputTokens >= minActualTokensForRatio &&
          typeof unpaired.estimatedInputTokens === "number" &&
          unpaired.estimatedInputTokens > 0
        ) {
          const ratio = unpaired.estimatedInputTokens / actualInputTokens;
          telemetry.calibrations.push({
            step: unpaired.step,
            modelId: unpaired.modelId,
            estimatedInputTokens: unpaired.estimatedInputTokens,
            actualInputTokens,
            ratio,
          });
          if (ratio < minEstimateRatio || ratio > maxEstimateRatio) {
            const message =
              `[e2e-calibration] model="${unpaired.modelId}" step=${unpaired.step} ` +
              `estimated=${unpaired.estimatedInputTokens} actual=${actualInputTokens} ` +
              `ratio=${ratio.toFixed(3)} outside [${minEstimateRatio}, ${maxEstimateRatio}]`;
            telemetry.warnings.push(message);
            console.warn(message);
          }
        }
        if (
          failMaxEstimateRatio !== false &&
          actualInputTokens >= minActualTokensForFailRatio &&
          typeof unpaired.estimatedInputTokens === "number" &&
          unpaired.estimatedInputTokens > 0
        ) {
          const ratio = unpaired.estimatedInputTokens / actualInputTokens;
          if (ratio > failMaxEstimateRatio) {
            const message =
              `[e2e-calibration] extreme token estimate blowup for model="${unpaired.modelId}" ` +
              `step=${unpaired.step}: estimated=${unpaired.estimatedInputTokens} ` +
              `actual=${actualInputTokens} ratio=${ratio.toFixed(3)} exceeds ${failMaxEstimateRatio}`;
            sessionMetaFor(ctx.session.id).pendingFailure = { message, runId };
          }
        }
      },
      "model.settled"(event, ctx) {
        if (event.data.outcome === "completed") return;
        const runId = event.data.runId;
        const purpose: "compaction" | "turn" =
          typeof runId === "string" && isCompactionRun(ctx.session.id, runId)
            ? "compaction"
            : "turn";
        if (event.data.outcome === "abandoned") {
          if (typeof runId === "string") {
            const meta = sessionMetaFor(ctx.session.id);
            meta.abandonedRunIds.add(runId);
            if (meta.pendingFailure?.runId === runId) {
              meta.pendingFailure = undefined;
            }
            const telemetry = entryFor(ctx.session.id);
            const paired = findLastCall(telemetry.calls, (entry) => entry.runId === runId);
            if (paired !== undefined) {
              paired.actualInputTokens = undefined;
              paired.runId = undefined;
            }
          }
          return;
        }
        if (typeof runId === "string") {
          const meta = sessionMetaStore().get(ctx.session.id);
          if (meta?.pendingFailure?.runId === runId) {
            meta.pendingFailure = undefined;
          }
        }
        const latest = findLastCall(
          entryFor(ctx.session.id).calls,
          (entry) =>
            entry.purpose === purpose &&
            entry.actualInputTokens === undefined &&
            entry.failed !== true,
        );
        if (latest !== undefined) latest.failed = true;
      },
      "context.settled"(event, ctx) {
        if (event.data.kind === "compaction" && event.data.outcome === "completed") {
          entryFor(ctx.session.id).compactionCount += 1;
        }
      },
    },
  });
}

/** Exposes stored calibration telemetry for a session over an HTTP GET route. */
export function createCalibrationTelemetryChannel(routePath = "/fixture-telemetry") {
  return defineChannel({
    routes: [
      GET(routePath, async (request) => {
        const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
        return Response.json(readCalibrationTelemetry(sessionId));
      }),
    ],
  });
}
