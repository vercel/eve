import { defineChannel, GET } from "eve/channels";
import type { EveEvalTurn } from "eve/evals";
import { defineHarness, type Harness } from "eve/experimental/harness";

export interface CalibrationCallEntry {
  readonly step: number;
  readonly purpose: "turn" | "compaction";
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly estimatedInputTokens: number | undefined;
  actualInputTokens?: number | undefined;
  runId?: string | undefined;
  failed?: boolean | undefined;
  readonly messageCount: number;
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
}

const DEFAULT_MIN_ACTUAL_TOKENS_FOR_RATIO = 1_000;
const DEFAULT_MIN_ESTIMATE_RATIO = 0.25;
const DEFAULT_MAX_ESTIMATE_RATIO = 3.0;
const MAX_STORED_SESSIONS = 200;

const STANDARD_PROVIDER_MODEL_SLUG =
  /^(?:openai|anthropic|google|xai|mistral|deepseek|cohere|meta|bedrock|vertex)\/[^\s/]+$/iu;

const TELEMETRY_STORE_KEY = Symbol.for("eve.e2e.calibration.telemetry");
const ABANDONED_RUNS_STORE_KEY = Symbol.for("eve.e2e.calibration.abandoned-runs");

function store(): Map<string, CalibrationSessionTelemetry> {
  const holder = globalThis as Record<symbol, Map<string, CalibrationSessionTelemetry> | undefined>;
  let current = holder[TELEMETRY_STORE_KEY];
  if (current === undefined) {
    current = new Map<string, CalibrationSessionTelemetry>();
    holder[TELEMETRY_STORE_KEY] = current;
  }
  return current;
}

function abandonedRunsStore(): Map<string, Set<string>> {
  const holder = globalThis as Record<symbol, Map<string, Set<string>> | undefined>;
  let current = holder[ABANDONED_RUNS_STORE_KEY];
  if (current === undefined) {
    current = new Map<string, Set<string>>();
    holder[ABANDONED_RUNS_STORE_KEY] = current;
  }
  return current;
}

function abandonedRunsFor(sessionId: string): Set<string> {
  const sessions = abandonedRunsStore();
  let runs = sessions.get(sessionId);
  if (runs === undefined) {
    if (sessions.size >= MAX_STORED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    runs = new Set<string>();
    sessions.set(sessionId, runs);
  }
  return runs;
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
    abandonedRunsStore().clear();
    return;
  }
  store().delete(sessionId);
  abandonedRunsStore().delete(sessionId);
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
  const throwOnMissingContextWindow =
    options.throwOnMissingContextWindow ?? process.env.EVE_E2E_STRICT_CALIBRATION === "1";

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
          throw new Error(message);
        }
      }
      try {
        return await below();
      } catch (error) {
        callEntry.failed = true;
        throw error;
      }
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
        if (abandonedRunsStore().get(ctx.session.id)?.has(runId) === true) {
          return;
        }
        const actualInputTokens = event.data.usage.inputTokens;
        const telemetry = entryFor(ctx.session.id);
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
      },
      "model.settled"(event, ctx) {
        if (event.data.outcome === "completed") return;
        if (event.data.outcome === "abandoned") {
          const runId = event.data.runId;
          if (typeof runId === "string") {
            abandonedRunsFor(ctx.session.id).add(runId);
            const telemetry = entryFor(ctx.session.id);
            const paired = findLastCall(telemetry.calls, (entry) => entry.runId === runId);
            if (paired !== undefined) {
              paired.actualInputTokens = undefined;
              paired.runId = undefined;
            }
          }
          return;
        }
        const latest = findLastCall(
          entryFor(ctx.session.id).calls,
          (entry) => entry.purpose === "turn" && entry.actualInputTokens === undefined,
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
