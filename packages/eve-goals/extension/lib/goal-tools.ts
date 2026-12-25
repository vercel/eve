import {
  commitShaMatches,
  HALTED_GOAL_STATES,
  HEX_COMMIT_SHA_RE,
  type GoalBlock,
  type GoalProgressEvent,
  type GoalProgressSchemaName,
  type GoalRequest,
  type GoalStateValue,
} from "./goal-progress.ts";
export { commitShaMatches, HALTED_GOAL_STATES, HEX_COMMIT_SHA_RE };
import type { GoalClientOptions } from "./goal-client.ts";
import type { GoalOptions } from "./goal-operation-schemas.ts";
import { GoalInputError } from "./input-error.ts";
import { bundleAllowsTool, resolveGoalBundle } from "./goal-bundles.ts";

import {
  assertCrossFamilyJudgeModel,
  DEFAULT_JUDGE_TIER,
  judgeSubagentTierFor,
  validateJudgeCriterionEvidence,
} from "./goal-judge-core.ts";
import {
  assertDispatchBaseIsIncumbent,
  assertKeepNotStale,
  assertWithinMaxExperiments,
  assertWithinMaxInflight,
  checkKeepIncumbent,
  checkMaxExperimentsCap,
  checkMaxInflightCap,
  countDispatchedExperiments,
  countInflightExperiments,
  DEFAULT_MAX_INFLIGHT,
  inFlightExperiments,
  isMaxExperimentsExhausted,
  isMaxExperimentsReached,
  isQualificationBaselineDispatch,
  latestIncumbentHead,
  resolveMaxInflight,
  resolveMeasuredExperimentVerdict,
  type IncumbentHead,
  type MaxExperimentsCheck,
  type MaxInflightCheck,
  type QualificationDispatchContext,
  type StaleKeepCheck,
} from "./goal-dispatch-core.ts";
import {
  buildGoalStatusDigest,
  type GoalStatusDigest,
  type GoalStatusFailingCheck,
  type GoalStatusIncumbent,
  type GoalStatusInFlightExperiment,
  type GoalStatusInput,
  type GoalStatusOpenDecision,
  type GoalStatusTarget,
} from "./goal-status-core.ts";
import {
  assertGoalDeadlineNotExpired,
  clampTimeoutToDeadline,
  DEFAULT_SHELL_TIMEOUT_MS,
  extractJsonPointer,
  isLegalGoalTransition,
  JUDGE_TIERS,
  matchNormalizedProtectedPath,
  matchProtectedPath,
  MAX_MEASURE_TIMEOUT_SEC,
  MAX_PROTECTED_GLOB_CHARS,
  mergeFrozenGuards,
  MIN_MEASURE_TIMEOUT_SEC,
  normalizeProtectedPath,
  normalizeRepoPath,
  parseContractGuards,
  parseGoalDeadlineMs,
  resolveMeasureTimeoutMs,
  validateProtectedPaths,
  type JudgeTier,
  type ParsedContractGuards,
  type ResolveMeasureTimeoutInput,
} from "./goal-tools-core.ts";
import { log } from "./log.ts";
import type { SandboxCommandRunner } from "./goal-measure-git.ts";
import type { GoalTurn as Turn } from "./host.ts";

export {
  assertDispatchBaseIsIncumbent,
  assertKeepNotStale,
  assertWithinMaxExperiments,
  assertWithinMaxInflight,
  checkKeepIncumbent,
  checkMaxExperimentsCap,
  checkMaxInflightCap,
  countDispatchedExperiments,
  countInflightExperiments,
  DEFAULT_MAX_INFLIGHT,
  inFlightExperiments,
  isMaxExperimentsExhausted,
  isMaxExperimentsReached,
  isQualificationBaselineDispatch,
  latestIncumbentHead,
  resolveMaxInflight,
  resolveMeasuredExperimentVerdict,
  type IncumbentHead,
  type MaxExperimentsCheck,
  type MaxInflightCheck,
  type QualificationDispatchContext,
  type StaleKeepCheck,
  buildGoalStatusDigest,
  type GoalStatusDigest,
  type GoalStatusFailingCheck,
  type GoalStatusIncumbent,
  type GoalStatusInFlightExperiment,
  type GoalStatusInput,
  type GoalStatusOpenDecision,
  type GoalStatusTarget,
  assertGoalDeadlineNotExpired,
  clampTimeoutToDeadline,
  DEFAULT_SHELL_TIMEOUT_MS,
  extractJsonPointer,
  isLegalGoalTransition,
  JUDGE_TIERS,
  matchNormalizedProtectedPath,
  matchProtectedPath,
  MAX_MEASURE_TIMEOUT_SEC,
  MAX_PROTECTED_GLOB_CHARS,
  mergeFrozenGuards,
  MIN_MEASURE_TIMEOUT_SEC,
  normalizeProtectedPath,
  normalizeRepoPath,
  parseContractGuards,
  parseGoalDeadlineMs,
  resolveMeasureTimeoutMs,
  validateProtectedPaths,
  type JudgeTier,
  type ParsedContractGuards,
  type ResolveMeasureTimeoutInput,
};

export interface GoalRecord {
  slug: string;
  goal?: string;
  teamId: string;
  scopeId?: string;
  ownerUserId: string;
  kickoffThread: string | null;
  progressRoot: string | null;
  request: GoalRequest;
  clientOptions?: GoalClientOptions | null;
  options?: GoalOptions | null;
  state: GoalStateValue;
  reason: string | null;
  seq: number;
  budgetUsdMicros: number;
  spentUsdMicros: number;
  deadlineAt: string | null;
}

export interface GoalProgressAppendInput {
  schema: Exclude<GoalProgressSchemaName, "goal.request">;
  version?: 1;
  data: Record<string, unknown>;
  summary?: string;
  id?: string;
  expectedDispatchSeq?: number;
  expectedIncumbentSeq?: number | null;
  dispatchLeaseHolder?: string;
}

export interface GoalProgressAppendResult {
  seq: number;
  messageId: string;
  schema: string;
  version: number;
  data: Record<string, unknown>;
}

export type ClaimOpeningResult =
  | "claimed"
  | "resuming"
  | "resume_wake"
  | "busy"
  | "already_open"
  | "invalid";

export interface GoalMeasurementAppendInput {
  dispatchSeq: number;
  exp: string;
  base: string;
  head: string;
  metric?: { baseValue: number; headValue: number; delta: number };
  results: readonly Record<string, unknown>[];
  achieved: boolean;
  receipt?: string;
  evidence?: string;
  summary: string;
}

export interface GoalMeasurementAppendResult {
  seq: number;
  messageId: string;
  verdictSeq: number;
  verdictMessageId: string;
}

export interface GoalToolRuntime {
  getGoal(slug: string): Promise<GoalRecord | null>;
  /** Whether a running goal on the board routes its events to this channel through a `channels.events` override. */
  isEventsChannel(scopeId: string, channel: string): Promise<boolean>;
  claimOpening?(slug: string, holder: string): Promise<ClaimOpeningResult>;
  isOpeningHeld?(slug: string, holder: string): Promise<boolean>;
  releaseOpening?(slug: string, holder: string): Promise<void>;
  claimContractFreeze?(slug: string, holder: string, key?: string): Promise<boolean>;
  isContractFreezeHeld?(slug: string, holder: string, key?: string): Promise<boolean>;
  releaseContractFreeze?(slug: string, holder: string, key?: string): Promise<void>;
  updateState(slug: string, state: GoalStateValue, reason?: string | null): Promise<void>;
  appendProgress(
    turn: Turn,
    slug: string,
    input: GoalProgressAppendInput,
  ): Promise<GoalProgressAppendResult>;
  appendMeasurement?(
    turn: Turn,
    slug: string,
    input: GoalMeasurementAppendInput,
  ): Promise<GoalMeasurementAppendResult | null>;
  listProgress(slug: string): Promise<GoalProgressEvent[]>;
  startSupervisor?(slug: string): Promise<void>;
  reconcileGoalCheckinSchedule?(
    turn: Turn,
    slug: string,
    orchestratorProfile: string,
    botChannel: string,
  ): Promise<void>;
  haltGoal?(
    slug: string,
    terminal: "completed" | "failed" | "canceled",
    reason: string,
    options?: {
      triggeringSessionId?: string;
      triggeringAgentId?: string;
      triggeringThreadId?: string;
    },
  ): Promise<void>;
  enforceMaxExperimentsCap?(
    slug: string,
    events: readonly GoalProgressEvent[],
    options?: {
      triggeringSessionId?: string;
      triggeringAgentId?: string;
      triggeringThreadId?: string;
    },
  ): Promise<{ halted: boolean; state: GoalStateValue } | null>;
  resolveJudgeModels?(
    slug: string,
    judgeTier: JudgeTier,
  ):
    | Promise<{ judgeModel: string; workerModels: readonly string[] }>
    | { judgeModel: string; workerModels: readonly string[] };
  assertSpendSettled?(
    slug: string,
    options?: {
      triggeringSessionId?: string;
      triggeringAgentId?: string;
      triggeringThreadId?: string;
    },
  ): Promise<void>;
  findPendingMeasurement?(
    slug: string,
    dispatchSeq: number,
    headSha: string,
  ): Promise<{ attemptId: string; resultJson: unknown; finalized?: boolean } | null>;
  beginPaidWork?(
    slug: string,
    meta?: { dispatchSeq?: number; experimentId?: string; headSha?: string },
  ): Promise<string | undefined>;
  claimMeasurementAttempt?(
    slug: string,
    meta: { dispatchSeq: number; experimentId: string; headSha: string },
  ): Promise<
    | { claimed: true; attemptId: string }
    | {
        claimed: false;
        status: "in_flight" | "completed" | "settled";
        attemptId: string;
        resultJson?: unknown;
        finalized?: boolean;
      }
  >;
  completePaidWork?(
    attemptId: string,
    outcome: { status: "completed" | "failed"; resultJson?: unknown; error?: string },
  ): Promise<void>;
  claimMeasurementFinalization?(attemptId: string, holder: string): Promise<boolean>;
  releaseMeasurementFinalization?(attemptId: string, holder: string): Promise<void>;
  markMeasurementFinalized?(attemptId: string, resultJson?: unknown): Promise<void>;
  reconcileSpend?(
    slug: string,
    options?: {
      triggeringSessionId?: string;
      triggeringAgentId?: string;
      triggeringThreadId?: string;
    },
  ): Promise<{ settled: boolean; reason?: string; error?: string }>;
  withMeasurementSandbox?<T>(
    slug: string,
    sandbox: SandboxCommandRunner,
    context: { session: unknown; conversation?: unknown; abortSignal?: AbortSignal },
    fn: (runner: SandboxCommandRunner) => Promise<T>,
  ): Promise<T>;
}

export async function validateGoalFreeze(input: {
  slug: string;
  goalState: GoalStateValue;
  block: GoalBlock;
  resolveJudgeModels?: GoalToolRuntime["resolveJudgeModels"];
}): Promise<void> {
  const { block } = input;
  if (block.schema !== "goal.contract" && block.schema !== "goal.criteria") return;
  if (block.schema === "goal.criteria" && input.goalState !== "qualifying") {
    throw new GoalInputError(
      `Cannot freeze goal.criteria in state "${input.goalState}"; freeze criteria during "qualifying" before entering "running".`,
      409,
    );
  }
  const parsed = parseContractGuards(block.data.guards);
  if (block.schema === "goal.contract" && parsed.judgeTier !== undefined) {
    throw new GoalInputError(
      "Cannot specify judge:<tier> guard on goal.contract; freeze judge:<tier> on goal.criteria instead.",
      400,
    );
  }
  validateProtectedPaths(parsed.protectedPaths);
  if (block.schema === "goal.contract") return;
  const judgeCriteria = block.data.criteria.filter((criterion) => criterion.kind === "judge");
  for (const criterion of judgeCriteria) validateJudgeCriterionEvidence(criterion);
  if (judgeCriteria.length === 0 && parsed.judgeTier === undefined) return;
  const judgeTier = parsed.judgeTier ?? DEFAULT_JUDGE_TIER;
  const resolvedModels = input.resolveJudgeModels
    ? await input.resolveJudgeModels(input.slug, judgeTier)
    : {
        judgeModel:
          judgeSubagentTierFor(judgeTier) === "verifier" ? "openai/gpt-5.4" : "openai/gpt-5.4-mini",
        workerModels: [process.env.MANAGED_AGENTS_MODEL ?? "google/gemini-4-neon"],
      };
  assertCrossFamilyJudgeModel({
    judgeTier,
    judgeModel: resolvedModels.judgeModel,
    workerModels: resolvedModels.workerModels,
  });
}

export function postedMessageId(posted: unknown): string | undefined {
  if (!posted || typeof posted !== "object") return undefined;
  if (
    "id" in posted &&
    typeof (posted as { id?: unknown }).id === "string" &&
    (posted as { id: string }).id.length > 0
  ) {
    return (posted as { id: string }).id;
  }
  if (
    "message" in posted &&
    posted.message &&
    typeof posted.message === "object" &&
    "id" in posted.message &&
    typeof (posted.message as { id?: unknown }).id === "string" &&
    (posted.message as { id: string }).id.length > 0
  ) {
    return (posted.message as { id: string }).id;
  }
  return undefined;
}

const goalLocks = new Map<string, Promise<unknown>>();

export async function withGoalLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = goalLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  goalLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (goalLocks.get(key) === chained) {
      goalLocks.delete(key);
    }
  }
}

export function requireGoalRuntime(runtime: GoalToolRuntime | undefined): GoalToolRuntime {
  if (!runtime) {
    throw new GoalInputError("Goal runtime is not configured on this extension.", 503);
  }
  return runtime;
}

export function requireGoalOrchestrator(turn: Turn, explicitSlug?: string): string {
  const slug = turn.row.goalSlug ?? turn.goalSlug;
  if (!slug || !bundleAllowsTool(resolveGoalBundle(turn.row, slug), "goal_report")) {
    throw new GoalInputError(
      "Only an agent holding the goal-orchestrator bundle can call this tool.",
      403,
    );
  }
  if (explicitSlug && explicitSlug !== slug) {
    throw new GoalInputError(
      `Goal bundle holder for "${slug}" cannot act on goal "${explicitSlug}".`,
      403,
    );
  }
  return slug;
}

export function requireGoalVerifier(turn: Turn, explicitSlug?: string): string {
  const slug = turn.row.goalSlug ?? turn.goalSlug;
  if (!slug || !bundleAllowsTool(resolveGoalBundle(turn.row, slug), "goal_verify")) {
    throw new GoalInputError(
      "Only an agent holding the goal-verifier bundle can call goal_verify.",
      403,
    );
  }
  if (explicitSlug && explicitSlug !== slug) {
    throw new GoalInputError(
      `Goal bundle holder for "${slug}" cannot measure goal "${explicitSlug}".`,
      403,
    );
  }
  return slug;
}

export function requireGoalParticipant(turn: Turn, explicitSlug?: string): string {
  const slug = turn.row.goalSlug ?? turn.goalSlug;
  if (!slug || !bundleAllowsTool(resolveGoalBundle(turn.row, slug), "goal_status")) {
    throw new GoalInputError(
      "Only an agent holding a goal-orchestrator or goal-verifier bundle can call goal_status.",
      403,
    );
  }
  if (explicitSlug && explicitSlug !== slug) {
    throw new GoalInputError(
      `Agent for goal "${slug}" cannot inspect goal "${explicitSlug}".`,
      403,
    );
  }
  return slug;
}

export function assertGoalNotHalted(goal: GoalRecord): void {
  if (HALTED_GOAL_STATES.has(goal.state)) {
    throw new GoalInputError(
      `Goal "${goal.slug}" is ${goal.state}; no further mutations are allowed.`,
      409,
    );
  }
}

export interface GoalToolDynamicContext {
  readonly session: {
    readonly auth: {
      readonly current?: {
        readonly attributes?: Readonly<Record<string, string | readonly string[] | undefined>>;
      } | null;
    };
  };
  readonly memo: <T>(key: unknown, fn: () => T | Promise<T>) => Promise<T>;
}

export async function resolveBundledGoalTool<T>(
  ctx: GoalToolDynamicContext,
  store: {
    get(id: string): Promise<{
      role?: string | null;
      rosterScope?: string | null;
      goalBundle?: string | null;
      goalSlug?: string | null;
    } | null>;
  },
  toolName: "goal_report" | "goal_verify" | "goal_status",
  tool: T,
): Promise<T | null> {
  const attrs = ctx.session.auth.current?.attributes;
  const rawAgentId = attrs?.agentId;
  const agentId = typeof rawAgentId === "string" ? rawAgentId : rawAgentId?.[0];
  if (!agentId) return null;
  const rawGoalSlug = attrs?.goalSlug;
  const goalSlug = typeof rawGoalSlug === "string" ? rawGoalSlug : rawGoalSlug?.[0];
  const allowed = await ctx.memo(
    ["goal-tool-visible", toolName, agentId, goalSlug ?? ""],
    async () => {
      const row = await store.get(agentId);
      if (!row) return false;
      const effectiveSlug = row.goalSlug ?? goalSlug;
      return Boolean(
        effectiveSlug && bundleAllowsTool(resolveGoalBundle(row, effectiveSlug), toolName),
      );
    },
  );
  return allowed ? tool : null;
}

export {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_GIT_TIMEOUT_MS,
  measureGitExperiment,
  runGitMeasurement,
  runWithTimeout,
  type GitCheckRunResult,
  type GitCheckSpec,
  type MeasureGitOptions,
  type MeasureGitResult,
  type RunGitMeasurementOptions,
  type RunGitMeasurementResult,
  type SandboxCommandRunner,
} from "./goal-measure-git.ts";
