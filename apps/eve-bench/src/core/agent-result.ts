import { constants } from "node:fs";
import { open } from "node:fs/promises";

import type {
  CompactionMetrics,
  OverheadMetrics,
  RecordedModels,
  SessionMetrics,
  Usage,
} from "./result.ts";

export interface AgentTelemetry {
  readonly status?: "completed" | "failed";
  /** The harness's own report that a model call completed; absent when false or unknown. */
  readonly reachedModel?: true;
  readonly usage?: Usage;
  readonly sessionMetrics?: readonly SessionMetrics[];
  readonly overhead?: OverheadMetrics;
  readonly compaction?: CompactionMetrics;
  readonly models?: RecordedModels;
  readonly failure?: { readonly type: string; readonly message: string };
}

const MAX_RESULT_BYTES = 8 * 1024 * 1024;

export function parseAgentTelemetry(value: unknown): AgentTelemetry {
  if (!isRecord(value)) return {};
  const result: {
    status?: AgentTelemetry["status"];
    reachedModel?: true;
    usage?: Usage;
    sessionMetrics?: SessionMetrics[];
    overhead?: OverheadMetrics;
    compaction?: CompactionMetrics;
    models?: RecordedModels;
    failure?: { type: string; message: string };
  } = {};
  if (value.status === "completed" || value.status === "failed") {
    result.status = value.status;
  }
  if (value.reachedModel === true) result.reachedModel = true;
  const failure = value.failure;
  if (
    isRecord(failure) &&
    typeof failure.type === "string" &&
    typeof failure.message === "string" &&
    Buffer.byteLength(failure.type) + Buffer.byteLength(failure.message) <= MAX_RESULT_BYTES &&
    failure.type.trim().length > 0 &&
    failure.message.trim().length > 0
  ) {
    // Keep strings intact until the collector redacts secrets, including across the output cap.
    result.failure = { type: failure.type, message: failure.message };
  }
  const usage = value.usage;
  if (
    isRecord(usage) &&
    isCount(usage.inputTokens) &&
    [usage.outputTokens, usage.cachedTokens, usage.costUsd].every(
      (count) => count === undefined || isCount(count),
    )
  ) {
    const normalizedUsage: {
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd?: number;
    } = {
      inputTokens: usage.inputTokens,
      outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : 0,
      cachedTokens: typeof usage.cachedTokens === "number" ? usage.cachedTokens : 0,
    };
    if (typeof usage.costUsd === "number") normalizedUsage.costUsd = usage.costUsd;
    result.usage = normalizedUsage;
  }
  const sessions = value.sessionMetrics;
  if (
    Array.isArray(sessions) &&
    sessions.length <= 100 &&
    sessions.every(
      (session) =>
        isRecord(session) &&
        Array.isArray(session.toolCallsPerTurn) &&
        session.toolCallsPerTurn.length <= 10_000 &&
        session.toolCallsPerTurn.every(
          (count: unknown) => isCount(count) && Number.isSafeInteger(count),
        ),
    )
  ) {
    result.sessionMetrics = sessions.map((session) => ({
      toolCallsPerTurn: [...session.toolCallsPerTurn],
    }));
  }
  const overhead = parseOverhead(value.overhead);
  if (overhead) result.overhead = overhead;
  const compaction = parseCompaction(value.compaction);
  if (compaction) result.compaction = compaction;
  const models = parseRecordedModels(value.models);
  if (models) result.models = models;
  return result;
}

const MAX_TOOL_NAMES = 200;

/** Each field stands alone: an invalid one is dropped (unavailable) without discarding the others. */
function parseOverhead(value: unknown): OverheadMetrics | undefined {
  if (!isRecord(value)) return undefined;
  const overhead: {
    firstStepInputTokens?: number;
    modelSteps?: number;
    toolCalls?: Record<string, number>;
  } = {};
  if (isInteger(value.firstStepInputTokens))
    overhead.firstStepInputTokens = value.firstStepInputTokens;
  if (isInteger(value.modelSteps)) overhead.modelSteps = value.modelSteps;
  const calls = value.toolCalls;
  if (isRecord(calls)) {
    const entries = Object.entries(calls);
    if (
      entries.length <= MAX_TOOL_NAMES &&
      entries.every(([name, count]) => name.length > 0 && name.length <= 200 && isInteger(count))
    ) {
      overhead.toolCalls = Object.fromEntries(entries) as Record<string, number>;
    }
  }
  return Object.keys(overhead).length ? overhead : undefined;
}

const MAX_COMPACTION_ENTRIES = 10_000;

/** All fields but `malformedEvents` are required: a partly valid object would mislead a comparison, so it is dropped whole. */
function parseCompaction(value: unknown): CompactionMetrics | undefined {
  if (!isRecord(value) || !isRecord(value.postCompaction)) return undefined;
  const {
    count,
    failed,
    triggerTokens,
    latencyMs,
    postCompaction,
    overflowErrors,
    malformedEvents,
  } = value;
  const { steps, inputTokens, cachedTokens } = postCompaction;
  if (
    !isInteger(count) ||
    !isInteger(failed) ||
    !isInteger(overflowErrors) ||
    (malformedEvents !== undefined && !isInteger(malformedEvents)) ||
    !isInteger(steps) ||
    !isInteger(inputTokens) ||
    !isInteger(cachedTokens) ||
    !Array.isArray(triggerTokens) ||
    triggerTokens.length > MAX_COMPACTION_ENTRIES ||
    !triggerTokens.every(isInteger) ||
    !Array.isArray(latencyMs) ||
    latencyMs.length > MAX_COMPACTION_ENTRIES ||
    !latencyMs.every(isCount)
  ) {
    return undefined;
  }
  const metrics: CompactionMetrics = {
    count,
    failed,
    triggerTokens: [...triggerTokens],
    latencyMs: [...latencyMs],
    postCompaction: { steps, inputTokens, cachedTokens },
    overflowErrors,
  };
  return malformedEvents === undefined ? metrics : { ...metrics, malformedEvents };
}

function isInteger(value: unknown): value is number {
  return isCount(value) && Number.isSafeInteger(value);
}

const MAX_MODEL_IDS = 16;
const MAX_DELEGATES = 8;

function parseRecordedModels(value: unknown): RecordedModels | undefined {
  if (!isRecord(value) || !isModelList(value.root)) return undefined;
  const delegates = value.delegates ?? {};
  if (!isRecord(delegates)) return undefined;
  const entries = Object.entries(delegates);
  if (
    entries.length > MAX_DELEGATES ||
    !entries.every(([name, models]) => name.length <= 64 && isModelList(models))
  ) {
    return undefined;
  }
  return {
    root: [...value.root],
    delegates: Object.fromEntries(
      entries.map(([name, models]) => [name, [...(models as string[])]]),
    ),
  };
}

function isModelList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_MODEL_IDS &&
    value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)
  );
}

export async function readAgentTelemetry(path: string): Promise<AgentTelemetry> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_RESULT_BYTES) return {};
    const buffer = Buffer.alloc(MAX_RESULT_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_RESULT_BYTES) return {};
    return parseAgentTelemetry(JSON.parse(buffer.subarray(0, size).toString("utf8")));
  } catch {
    return {};
  } finally {
    await file?.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
