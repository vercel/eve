import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { nonnegative, wholeCount } from "./comparison-statistics.ts";
import { compact } from "./object.ts";
import type { OverheadMetrics, RecordedModels, SessionMetrics, Usage } from "./result.ts";

export interface AgentTelemetry {
  readonly status?: "completed" | "failed";
  /** The harness's own report that a model call completed; absent when false or unknown. */
  readonly reachedModel?: true;
  readonly usage?: Usage;
  readonly sessionMetrics?: readonly SessionMetrics[];
  readonly overhead?: OverheadMetrics;
  readonly models?: RecordedModels;
  readonly failure?: { readonly type: string; readonly message: string };
}

const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_NAMES = 200;
const MAX_MODEL_IDS = 16;
const MAX_DELEGATES = 8;

/** Keeps each valid field and drops invalid ones; strings stay intact until the collector redacts secrets. */
export function parseAgentTelemetry(value: unknown): AgentTelemetry {
  if (!isRecord(value)) return {};
  const { failure, usage, sessionMetrics: sessions } = value;
  const validFailure =
    isRecord(failure) &&
    typeof failure.type === "string" &&
    typeof failure.message === "string" &&
    Buffer.byteLength(failure.type) + Buffer.byteLength(failure.message) <= MAX_RESULT_BYTES &&
    failure.type.trim().length > 0 &&
    failure.message.trim().length > 0;
  const validUsage =
    isRecord(usage) &&
    nonnegative(usage.inputTokens) &&
    [usage.outputTokens, usage.cachedTokens, usage.costUsd].every(
      (count) => count === undefined || nonnegative(count),
    );
  const validSessions =
    Array.isArray(sessions) &&
    sessions.length <= 100 &&
    sessions.every(
      (session) =>
        isRecord(session) &&
        Array.isArray(session.toolCallsPerTurn) &&
        session.toolCallsPerTurn.length <= 10_000 &&
        session.toolCallsPerTurn.every(wholeCount),
    );
  return compact({
    status: value.status === "completed" || value.status === "failed" ? value.status : undefined,
    reachedModel: value.reachedModel === true ? (true as const) : undefined,
    failure: validFailure
      ? { type: failure.type as string, message: failure.message as string }
      : undefined,
    usage: validUsage
      ? compact({
          inputTokens: usage.inputTokens as number,
          outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : 0,
          cachedTokens: typeof usage.cachedTokens === "number" ? usage.cachedTokens : 0,
          costUsd: typeof usage.costUsd === "number" ? usage.costUsd : undefined,
        })
      : undefined,
    sessionMetrics: validSessions
      ? sessions.map((session) => ({ toolCallsPerTurn: [...session.toolCallsPerTurn] }))
      : undefined,
    overhead: parseOverhead(value.overhead),
    models: parseRecordedModels(value.models),
  });
}

function parseOverhead(value: unknown): OverheadMetrics | undefined {
  if (!isRecord(value)) return undefined;
  const calls = isRecord(value.toolCalls) ? Object.entries(value.toolCalls) : undefined;
  const overhead = compact({
    firstStepInputTokens: wholeCount(value.firstStepInputTokens)
      ? value.firstStepInputTokens
      : undefined,
    modelSteps: wholeCount(value.modelSteps) ? value.modelSteps : undefined,
    toolCalls:
      calls &&
      calls.length <= MAX_TOOL_NAMES &&
      calls.every(([name, count]) => name.length > 0 && name.length <= 200 && wholeCount(count))
        ? (Object.fromEntries(calls) as Record<string, number>)
        : undefined,
  });
  return Object.keys(overhead).length ? overhead : undefined;
}

function parseRecordedModels(value: unknown): RecordedModels | undefined {
  if (!isRecord(value) || !isModelList(value.root)) return undefined;
  const delegates = value.delegates ?? {};
  if (!isRecord(delegates)) return undefined;
  const entries = Object.entries(delegates);
  if (
    entries.length > MAX_DELEGATES ||
    !entries.every(([name, models]) => name.length <= 64 && isModelList(models))
  )
    return undefined;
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

/** Reads a harness's telemetry file without following links; anything unreadable, oversized, or malformed is empty. */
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
