import type { GoalStateValue } from "./goal-progress-core.ts";
import { GoalInputError } from "./input-error.ts";
import { matchGlob } from "./glob.ts";

const LEGAL_TRANSITIONS: Record<GoalStateValue, ReadonlySet<GoalStateValue>> = {
  requested: new Set(["opening", "canceled"]),
  opening: new Set(["qualifying", "failed", "canceled"]),
  qualifying: new Set(["running", "blocked", "failed", "canceled"]),
  running: new Set(["blocked", "awaiting_approval", "completed", "failed", "canceled"]),
  blocked: new Set(["qualifying", "running", "failed", "canceled"]),
  awaiting_approval: new Set(["running", "completed", "failed", "canceled"]),
  halting: new Set(),
  completed: new Set(),
  failed: new Set(),
  canceled: new Set(),
};

export function isLegalGoalTransition(from: GoalStateValue, to: GoalStateValue): boolean {
  return LEGAL_TRANSITIONS[from]?.has(to) ?? false;
}

export const DEFAULT_SHELL_TIMEOUT_MS = 300_000;
export const MIN_MEASURE_TIMEOUT_SEC = 1;
export const MAX_MEASURE_TIMEOUT_SEC = 3600;

export const JUDGE_TIERS = ["fast", "frontier"] as const;
export type JudgeTier = (typeof JUDGE_TIERS)[number];

export interface ParsedContractGuards {
  protectedPaths: string[];
  extract?: string;
  setup: string[];
  timeoutSec?: number;
  judgeTier?: JudgeTier;
}

function validateTimeoutSec(value: number, label: string): number {
  if (
    !Number.isInteger(value) ||
    value < MIN_MEASURE_TIMEOUT_SEC ||
    value > MAX_MEASURE_TIMEOUT_SEC
  ) {
    throw new GoalInputError(
      `${label} must be an integer between ${MIN_MEASURE_TIMEOUT_SEC} and ${MAX_MEASURE_TIMEOUT_SEC} seconds.`,
      400,
    );
  }
  return value;
}

export function parseContractGuards(guards?: readonly string[]): ParsedContractGuards {
  const protectedPaths: string[] = [];
  const setup: string[] = [];
  let extract: string | undefined;
  let timeoutSec: number | undefined;
  let judgeTier: JudgeTier | undefined;
  for (const raw of guards ?? []) {
    const entry = raw.trim();
    if (entry.startsWith("protected:")) {
      const path = entry.slice("protected:".length).trim();
      if (path) protectedPaths.push(path);
    } else if (entry.startsWith("extract:") && extract === undefined) {
      const ptr = entry.slice("extract:".length).trim();
      if (ptr) extract = ptr;
    } else if (entry.startsWith("setup:")) {
      const cmd = entry.slice("setup:".length).trim();
      if (cmd) setup.push(cmd);
    } else if (entry.startsWith("timeout:")) {
      if (timeoutSec !== undefined) {
        throw new GoalInputError(
          "Contract guards may specify at most one timeout:<seconds> entry.",
          400,
        );
      }
      const rawSec = entry.slice("timeout:".length).trim();
      if (!/^\d+$/.test(rawSec)) {
        throw new GoalInputError(
          `Invalid timeout guard "${entry}": expected a positive integer between ${MIN_MEASURE_TIMEOUT_SEC} and ${MAX_MEASURE_TIMEOUT_SEC} seconds.`,
          400,
        );
      }
      timeoutSec = validateTimeoutSec(Number(rawSec), `Invalid timeout guard "${entry}": timeout`);
    } else if (entry.startsWith("judge:")) {
      if (judgeTier !== undefined) {
        throw new GoalInputError(
          "Contract guards may specify at most one judge:<tier> entry.",
          400,
        );
      }
      const rawTier = entry.slice("judge:".length).trim().toLowerCase();
      if (rawTier !== "fast" && rawTier !== "frontier") {
        throw new GoalInputError(
          `Invalid judge guard "${entry}": expected "judge:fast" or "judge:frontier".`,
          400,
        );
      }
      judgeTier = rawTier;
    }
  }
  const parsed: ParsedContractGuards = {
    protectedPaths,
    setup,
  };
  if (extract !== undefined) parsed.extract = extract;
  if (timeoutSec !== undefined) parsed.timeoutSec = timeoutSec;
  if (judgeTier !== undefined) parsed.judgeTier = judgeTier;
  return parsed;
}

export function mergeFrozenGuards(
  contractGuards?: readonly string[],
  criteriaGuards?: readonly string[],
): ParsedContractGuards {
  const contract = parseContractGuards(contractGuards);
  if (contract.judgeTier !== undefined) {
    throw new GoalInputError(
      "Invalid frozen goal.contract: judge:<tier> guard is allowed only on goal.criteria.",
      400,
    );
  }
  const criteria = parseContractGuards(criteriaGuards);
  const extract = contract.extract ?? criteria.extract;
  const timeouts = [contract.timeoutSec, criteria.timeoutSec].filter((sec) => sec !== undefined);
  const merged: ParsedContractGuards = {
    protectedPaths: [...contract.protectedPaths, ...criteria.protectedPaths],
    setup: [...contract.setup, ...criteria.setup],
  };
  if (extract !== undefined) merged.extract = extract;
  if (timeouts.length > 0) merged.timeoutSec = Math.max(...timeouts);
  if (criteria.judgeTier !== undefined) merged.judgeTier = criteria.judgeTier;
  return merged;
}

export interface ResolveMeasureTimeoutInput {
  frozenTimeoutSec?: number;
  inputTimeoutSec?: number;
  deadlineAt?: string | null;
  nowMs: number;
}

export function parseGoalDeadlineMs(deadlineAt?: string | null): number | undefined {
  if (deadlineAt === undefined || deadlineAt === null || deadlineAt === "") {
    return undefined;
  }
  const deadlineMs = Date.parse(deadlineAt);
  if (!Number.isFinite(deadlineMs)) {
    throw new GoalInputError(`Invalid goal deadlineAt "${deadlineAt}".`, 400);
  }
  return deadlineMs;
}

export function clampTimeoutToDeadline(
  requestedMs: number,
  deadlineMs: number | undefined,
  nowMs: number,
  deadlineLabel?: string,
): number {
  if (deadlineMs === undefined) {
    return requestedMs;
  }
  if (!Number.isFinite(nowMs)) {
    throw new GoalInputError("Invalid current timestamp for deadline comparison.", 400);
  }
  const remainingMs = deadlineMs - nowMs;
  if (remainingMs <= 0) {
    const label = deadlineLabel ?? new Date(deadlineMs).toISOString();
    throw new GoalInputError(
      `Goal deadline (${label}) has already passed; cannot continue measurement.`,
      409,
    );
  }
  return Math.min(requestedMs, remainingMs);
}

export function assertGoalDeadlineNotExpired(
  deadlineAt: string | null | undefined,
  nowMs: number,
): number | undefined {
  const deadlineMs = parseGoalDeadlineMs(deadlineAt);
  if (deadlineMs !== undefined) {
    clampTimeoutToDeadline(1, deadlineMs, nowMs, deadlineAt ?? undefined);
  }
  return deadlineMs;
}

export function resolveMeasureTimeoutMs(input: ResolveMeasureTimeoutInput): number {
  const frozenSec =
    input.frozenTimeoutSec !== undefined
      ? validateTimeoutSec(input.frozenTimeoutSec, "Frozen contract timeout")
      : undefined;
  const inputSec =
    input.inputTimeoutSec !== undefined
      ? validateTimeoutSec(input.inputTimeoutSec, "timeoutSec")
      : undefined;

  if (frozenSec !== undefined && inputSec !== undefined && inputSec !== frozenSec) {
    throw new GoalInputError(
      `Cannot override frozen contract timeout (${frozenSec}s) with timeoutSec=${inputSec}.`,
      400,
    );
  }

  const effectiveSec = frozenSec ?? inputSec;
  const requestedMs = effectiveSec !== undefined ? effectiveSec * 1_000 : DEFAULT_SHELL_TIMEOUT_MS;
  const deadlineMs = parseGoalDeadlineMs(input.deadlineAt);
  return clampTimeoutToDeadline(
    requestedMs,
    deadlineMs,
    input.nowMs,
    input.deadlineAt ?? undefined,
  );
}

export const MAX_PROTECTED_GLOB_CHARS = 512;

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

export function normalizeProtectedPath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .trim()
    .replace(/^(?:\.\/)+/, "");
}

export function validateProtectedPaths(patterns: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const pattern of patterns) {
    const clean = normalizeProtectedPath(pattern);
    if (!clean) continue;
    if (clean.length > MAX_PROTECTED_GLOB_CHARS) {
      throw new GoalInputError(
        `Protected path glob exceeds maximum length of ${MAX_PROTECTED_GLOB_CHARS} characters.`,
        400,
      );
    }
    normalized.push(clean);
  }
  return normalized;
}

export function matchProtectedPath(filePath: string, patterns: readonly string[]): boolean {
  return matchNormalizedProtectedPath(
    normalizeRepoPath(filePath),
    validateProtectedPaths(patterns),
  );
}

export function matchNormalizedProtectedPath(
  normalizedFile: string,
  normalizedPatterns: readonly string[],
): boolean {
  for (const clean of normalizedPatterns) {
    if (clean.endsWith("/") && normalizedFile.startsWith(clean)) return true;
    if (matchGlob(clean, normalizedFile)) return true;
  }
  return false;
}

export function extractJsonPointer(rawOutput: string, pointer: string): number {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    throw new GoalInputError("Metric command produced empty output.", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    let found: unknown;
    for (const line of lines) {
      try {
        found = JSON.parse(line.trim());
        break;
      } catch {}
    }
    if (found === undefined) {
      throw new GoalInputError("Metric command output is not valid JSON.", 400);
    }
    parsed = found;
  }

  const tokens =
    pointer === "" || pointer === "/"
      ? []
      : pointer
          .replace(/^\//, "")
          .split("/")
          .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));

  let current: unknown = parsed;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      const idx = Number(token);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        throw new GoalInputError(`JSON pointer "${pointer}" out of bounds at "${token}".`, 400);
      }
      current = current[idx];
    } else if (
      current &&
      typeof current === "object" &&
      token in (current as Record<string, unknown>)
    ) {
      current = (current as Record<string, unknown>)[token];
    } else {
      throw new GoalInputError(`JSON pointer "${pointer}" not found at "${token}".`, 400);
    }
  }

  if (typeof current !== "number" || !Number.isFinite(current)) {
    throw new GoalInputError(`JSON pointer "${pointer}" did not resolve to a finite number.`, 400);
  }
  return current;
}
