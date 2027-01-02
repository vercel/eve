import type { RecoveryRound, RecoveryPanel } from "./recovery.js";
import type { FollowUp } from "./follow-ups.js";
import type { TranscriptLabel } from "./transcripts.js";
import type { SandboxSession } from "eve/sandbox";
import type { AgentReasoningDefinition, AgentStaticModelDefinition } from "eve";
import type { ToolContext } from "eve/tools";
import type { FrictionOptions } from "./friction-types.js";

/** The observed state of one independent verification check. */
export type Verdict = "passed" | "failed" | "unavailable" | "pending";
/** One named verification result and the evidence or limitation behind it. */
export interface Check {
  name: string;
  status: Verdict;
  reason: string;
  url?: string;
}
/** Fixed evidence time range in Unix epoch seconds (`[from, to)`). */
export interface Window {
  from: number;
  to: number;
}
export interface Run {
  id: string;
  status: string;
  model?: string;
  deploymentId?: string;
  createdAt: number;
  completedAt?: number;
  scheduled: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    reasoningTokens?: number;
    costUsd?: number;
  };
  sessionId?: string;
  trigger?: string;
  commitSha?: string;
  frameworkVersion?: string;
  turns?: number;
  subagents?: number;
  remoteSubagent?: boolean;
}
/** Content-free facts about one call, such as an exit code, status or subcommand. */
export type ObservationAttributes = Record<string, string | number | boolean>;
export interface Observation {
  id: string;
  at: number;
  session: string;
  turn: string;
  principal: string;
  kind: "tool" | "turn" | "reply" | "feedback" | "gap";
  target: string;
  outcome?: string;
  durationMs?: number;
  fingerprint?: string;
  repeatBlocked?: true;
  diagnostic?: { field: "code" | "error.code"; key: string; status?: number; conflicting?: true };
  classification?: "resolved" | "unresolved" | "changed" | "unchanged" | "lost";
  transcript?: TranscriptLabel;
  followUp?: FollowUp;
  feedback?: "correction" | "success" | "failure";
  confidence?: number;
  revision?: string;
  error?: { name?: string; code: string };
  attributes?: ObservationAttributes;
  degraded?: boolean;
  delegated?: { parent: string; root: string };
  count?: number;
}
/** What `telemetry.classify` sees about one settled tool call. Inputs and outputs never leave the hook. */
export interface ToolCallFacts {
  name: string;
  outcome: string;
  input?: unknown;
  output?: unknown;
  error?: {
    name?: string;
    code: string;
    /** The error message, so a host can derive a content-free category. It is never stored. */
    message?: string;
  };
  delegated: boolean;
}
/** Content-free attributes for one call, and whether its returned result reports a failure. */
export interface ToolCallClassification {
  attributes?: ObservationAttributes;
  degraded?: boolean;
}
type Spread = { p50: number; p95: number; max: number };
/** Content-free aggregates over the Agent Runs traces in a window. */
export interface TraceInsights {
  window: Window;
  coverage: {
    runs: number;
    requested: number;
    read: number;
    unavailable: number;
    failed: number;
    contentOmitted: number;
    truncated: boolean;
    reasons: string[];
  };
  runs: {
    byStatus: Record<string, number>;
    byTrigger: Record<string, number>;
    byModel: Record<string, number>;
    byFrameworkVersion: Record<string, number>;
    byCommit: { commit: string; runs: number; failed: number }[];
  };
  turns: {
    total: number;
    byStatus: Record<string, number>;
    errorCodes: { key: string; count: number }[];
    finishReasons: Record<string, number>;
    principals: Record<string, number>;
    sessionLimitContinuations: number;
    humanInputRequests: number;
    durationMs?: Spread;
    steps?: Spread;
  };
  tools: {
    name: string;
    calls: number;
    statuses: Record<string, number>;
    errorCodes: { key: string; count: number }[];
    maxPerTurn: number;
    turnsWithBurst: number;
    subagentCalls: number;
    durationMs?: Spread;
  }[];
  decisions: Record<string, number>;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    cacheCreationInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    costUsd: number;
    cacheHitRatio: number;
    tokensPerTurn?: Spread;
    costPerTurnUsd?: Spread;
  };
}
export interface FailureCoverage {
  failures: number;
  uncategorized: number;
  comparison?: {
    compared: number;
    resolved: number;
    changed: number;
    lost: number;
    unresolved: number;
  };
  withShape: number;
  missingText: number;
  unrecorded: number;
  shapes: { shape: string; count: number }[];
  groups: {
    target: string;
    signature?: string;
    exitCode?: number;
    status?: string;
    shape?: string;
    missingText?: boolean;
    count: number;
  }[];
  remaining: number;
}
/** Cross-tool failure counts grouped by error category or specific error code. */
export interface FailureTheme {
  theme: string;
  failures: number;
  tools: number;
  principals: number;
  topTools: string[];
}
/** Window-wide tool, turn, feedback and run counts the analyst reads beside a finding. */
export interface TelemetryOverview {
  window: Window;
  failureCoverage?: FailureCoverage;
  failureThemes?: FailureTheme[];
  tools: { target: string; calls: number; failures: number; delegated: number }[];
  turns: Record<string, number>;
  rejectedCalls: number;
  feedback: Record<string, number>;
  runs: Record<string, number>;
  telemetryGaps: number;
}
/** Durable per-finding investigation memory across cycles and base commits. */
export interface InvestigationRecord {
  findingId: string;
  target: string;
  metric: Metric;
  createdAt?: number;
  updatedAt?: number;
  lastCheckedAt: number;
  lastBase: string;
  lastOutcome:
    | "no-action"
    | "rejected"
    | "proposed"
    | "merged"
    | "shipped"
    | "blocked"
    | "rolled-back";
  consecutiveRejections: number;
  totalInvestigations: number;
  lastFinding: Pick<Finding, "count" | "samples" | "principals">;
  lastReason?: string;
}
/** One candidate finding triaged during the current cycle before coding or stopping. */
export interface TriageEntry {
  finding: Finding;
  outcome: "no-action";
  reason: string;
}
/** What the analyst receives with a new finding, kept on the experiment until analysis ends. */
export interface AnalysisContext {
  source: {
    window: Window;
    complete: boolean;
    observationsComplete: boolean;
    reasons: string[];
    checks: Check[];
  };
  overview: TelemetryOverview;
  otherFindings: Finding[];
  history: { id: string; finding: Finding; status: Experiment["status"]; reason?: string }[];
  priorInvestigation?: InvestigationRecord;
}
/** Aggregated, pseudonymous per-turn attribution for explicitly corrected or reported root turns. */
export interface CorrectionAttribution {
  turns: number;
  sessions: number;
  principals: number;
  concentration: { topSessionShare: number; topPrincipalShare: number };
  outcomes: { completed: number; failed: number; cancelled: number; unknown: number };
  revisions: { revision: string; turns: number; corrections: number; principals: number }[];
  tools: {
    target: string;
    turns: number;
    failedTurns: number;
    principals: number;
    totalTurns: number;
  }[];
  failures: { key: string; turns: number; principals: number }[];
  transcripts: Record<string, number>;
  targets: { target: string; turns: number }[];
  baseline?: { turns: number; corrections: number; principals: number };
}
/** Aggregated, pseudonymous evidence behind one finding, for the analyst and the ledger. */
export interface FindingEvidence {
  target: string;
  metric: Metric;
  window: Window;
  samples: number;
  failures: number;
  sessions: number;
  turns: number;
  principals: number;
  failedPrincipals: number;
  delegated: { calls: number; failures: number };
  outcomes: Record<string, number>;
  errors: { key: string; count: number }[];
  attributes: Record<string, { value: string; calls: number; failures: number }[]>;
  concentration: { topSessionShare: number; topPrincipalShare: number };
  turnImpact: Record<string, number>;
  recovery: {
    /** When false, retry counts are unavailable and unrecovered is an upper bound. */
    available?: boolean;
    recoveredInTurn: number;
    retriedSameInput: number;
    unrecovered: number;
    repeatedFailures?: number;
    blockedRepeats?: number;
    selfHealedAdjusted?: number;
    recoveredAfterHuman?: number;
  };
  /** One recurring failure family. Probes are synthetic and a candidate is never a confirmed category. */
  failureCase?: {
    unknowns: number;
    roots: number;
    repeatedFailures: number;
    recovered: number;
    priorUnknowns?: number;
    probes?: { example: Record<string, unknown>; control: Record<string, unknown> };
    candidate?: { category: string; trainingRoots: number; validationRoots: number };
  };
  revisions: { revision: string; calls: number; failures: number }[];
  latencyMs?: { p50: number; p95: number; max: number };
  feedback: { corrections: number; failures: number; successes: number };
  /** Per-turn breakdown of explicitly corrected or reported root turns, omitted on partial windows. */
  correctionAttribution?: CorrectionAttribution;
  baseline?: { window: Window; samples: number; failures: number };
  signatures: {
    signature: string;
    failures: number;
    sessions: number;
    principals: number;
    unrecovered: number;
    baselineFailures?: number;
  }[];
  telemetryGaps: number;
}
export interface Evidence {
  window: Window;
  complete: boolean;
  reasons: string[];
  runs: Run[];
  observations: Observation[];
  observationsComplete: boolean;
}
/** A capability or UX signal that can justify an improvement. */
export type Metric =
  | "correction"
  | "classification"
  | "failure"
  | "latency"
  | "redundancy"
  | "friction";
/** Counts of reviewed exchanges and recurring quality patterns, never the source text. */
export interface TranscriptInsights {
  completed: number;
  reviewed: number;
  unavailable: number;
  sessions: number;
  /** Repeated inferred signals by distinct enrolled people, separate from ranked findings. */
  followUps?: { patterns: { pattern: string; people: number; measured: number }[] };
  patterns: Finding[];
}
/** An aggregate issue with its supporting sample and principal counts. */
export interface Finding {
  id: string;
  target: string;
  metric: Metric;
  count: number;
  samples: number;
  principals: number;
  summary: string;
}
/** A falsifiable finding, proposed change, and executable regression plan. */
export interface Hypothesis {
  findingId: string;
  hypothesis: string;
  change: string;
  regression: string;
}
/** Real comparable quality, failure, correction, latency, and optional cost measurements. */
export interface Cohort {
  sampleSize: number;
  quality: number;
  correctionRate: number;
  failureRate: number;
  p95LatencyMs: number;
  costPerSessionUsd?: number;
}
/** Application-specific behavior proof for one immutable candidate head. */
export interface ChangeProof {
  status: Verdict;
  reason: string;
  head: string;

  /** Real measurements, never generated or inferred by the maintainer. */
  metrics?: {
    before: Cohort;
    after: Cohort;
    target: "quality" | "correctionRate" | "failureRate" | "p95LatencyMs";
  };
}
/** An immutable Vercel deployment and its verified project, team, source, and environment. */
export interface Deployment {
  id: string;
  url: string;
  sha: string;
  projectId: string;
  teamId: string;
  environment: "production" | "preview";
  ready: boolean;
}
/** Runtime verification with an explicit causal judgment for rollback. */
export interface RuntimeProof {
  status: Verdict;
  reason: string;
  deploymentId: string;

  /** Set only after correlating an observed regression with this release. */
  causedByRelease?: boolean;
}
/** A confirmed idempotent host-bot delivery with a receipt URL. */
export interface Receipt {
  status: "sent" | "already-sent";
  id: string;
  url: string;
}
/** Forge evidence with explicit text completeness, bounded display and full-content digests. */
export interface ReviewFeedback {
  comments: { id: string; body: string; url: string }[];
  commentsDigest?: string;
  omittedComments?: number;
  truncated?: boolean;
  threads: {
    id: string;
    resolved: boolean;
    outdated: boolean;
    body: string;
    canAutoResolve?: boolean;
  }[];
  threadsDigest?: string;
  reviews: { id: string; state: string; body: string; submittedAt: string }[];
  reviewsDigest?: string;
}
/** A published branch, exact head, full intended paths, and PR identity. */
export interface Candidate {
  branch: string;
  head: string;
  pr: number;
  url: string;
  base: string;
  changedPaths: string[];
  addressedThreads: string[];
  publishedAt: number;
}
/** A release attempt, its saved known-good baseline, verification, and rollback state. */
export interface Release {
  sha: string;
  baseline: Deployment;
  baselineChecks: Check[];
  deployment?: Deployment;
  checks?: Check[];
  verifiedAt?: number;
  deployStartedAt?: number;
  deployAttempts?: number;
  rollback?: { deployment: Deployment; checks: Check[]; revertedBy?: Candidate };
}
/** The durable finding-to-release state, pending operations, and recovery intent. */
export interface Experiment {
  id: string;
  createdAt: number;
  updatedAt: number;
  rootSession: string;
  previousRootSessions?: string[];
  /** Pseudonym of the person whose request started the current cycle; absent for the app schedule. */
  requester?: string;
  /** The evidence window the experiment's finding came from. */
  window?: Window;
  runId?: string;
  coordinatorSession?: string;
  writerSession?: string;
  status:
    | "analyzing"
    | "coding"
    | "review"
    | "ready"
    | "merging"
    | "deploying"
    | "monitoring"
    | "shipped"
    | "merged"
    | "superseded"
    | "rejected"
    | "blocked"
    | "rolled-back";
  base: string;
  finding: Finding;
  evidence?: FindingEvidence;
  recoveryRounds?: RecoveryRound[];
  traces?: TraceInsights;
  transcripts?: TranscriptInsights;
  failureCoverage?: Report["failureCoverage"];
  correctionOutcomes?: Report["correctionOutcomes"];
  context?: AnalysisContext;
  triage?: TriageEntry[];
  queue?: { finding: Finding; evidence?: FindingEvidence }[];
  hypothesis?: Hypothesis;
  attempts: number;
  candidate?: Candidate;
  checks: Check[];
  feedback?: ReviewFeedback;
  attemptedHead?: string;
  verifiedHead?: string;
  previewHead?: string;
  reviewedDigest?: string;
  reviewDigest?: string;
  release?: Release;
  reason?: string;
  publishIntent?: {
    expectedHead: string;
    digest: string;
    paths: string[];
    summary: string;
    addressedThreads: string[];
  };
  baseUpdate?: { expectedHead: string; base: string; startedAt: number; attempts: number };
}
export interface Lease {
  owner: string;
  fence: number;
  until: number;
}
export interface Active {
  lease: Lease;
  experiment: Experiment | null;
}
/** A nightly decision, available evidence, experiment links, and next-action reason. */
export interface Report {
  id: string;
  date: string;
  status:
    | Experiment["status"]
    | "already-running"
    | "recovery-blocked"
    | "insufficient-evidence"
    | "no-findings"
    | "setup-blocked"
    | "revert-blocked"
    | "no-change"
    | "interrupted";
  checks: Check[];
  findings: Finding[];
  /** Earlier candidates triaged as no-action in this cycle before coding or stopping. */
  triage?: TriageEntry[];
  /** Distinct turns with explicit negative feedback by execution outcome. Completion does not imply task success. */
  correctionOutcomes?: { completed: number; failed: number; cancelled: number; unknown: number };
  /** Failed tool calls and same-call classification changes, without individual error fingerprints. */
  failureCoverage?: Pick<FailureCoverage, "failures" | "uncategorized" | "comparison"> & {
    /** Per-window counts. Candidates are hypotheses, never credited as classifications. Missing for partial evidence. */
    learning?: {
      recurring: number;
      candidates: number;
      retried: number;
      repeatedFailures: number;
      recovered: number;
      blocked: number;
    };
  };
  transcripts?: TranscriptInsights;
  experiment?: Pick<
    Experiment,
    "id" | "status" | "reason" | "hypothesis" | "candidate" | "release"
  >;
  usage?: { runs: number; pricedRuns: number; reportedCostUsd: number | null };
  /** The evidence window this report analyzed, when the cycle read new evidence. */
  window?: Window;
}
export type ReportStatus = Report["status"];

/** An independent analyst or maintainer model and its actual context and reasoning settings. */
export type RoleModel =
  | AgentStaticModelDefinition
  | {
      model: AgentStaticModelDefinition;
      modelContextWindowTokens?: number;
      reasoning?: AgentReasoningDefinition;
    };
/** A privileged extension operation a person asks for. */
export type AccessOperation = "cycle" | "status" | "doctor";
/**
 * The verified caller and conversation a host `authorize` callback decides on. It is never asked
 * while other people's messages steer the turn (`auth.steeredBy`); those requests are refused.
 */
export interface AccessRequest {
  operation: AccessOperation;
  /** Verified session identities: the current caller and, when present, who started the session. */
  auth: ToolContext["session"]["auth"];
  /** The conversation the request arrived in, when the channel reports one. */
  conversation: ToolContext["conversation"] | undefined;
  /** The schedule that started this session, when one did. */
  schedule: ToolContext["session"]["schedule"] | null;
}
/** Host-owned identities, services, models, policy, proofs, reporting, and trusted release configuration. */
export interface SelfImprovementOptions {
  instance: string;
  project: { teamId: string; projectId: string; productionUrl: string };
  repository: { owner: string; name: string; branch?: string; directory?: string };

  /**
   * One trusted principal allowed to start cycles and read the ledger in a private direct
   * conversation or their own schedule. Ignored when `authorize` is set. Never infer ownership
   * from a message.
   */
  owner?: { authenticator: string; principalId: string };
  /**
   * Host policy for who may start a cycle (`self-improvement__cycle`), read the ledger
   * (`status`), or inspect setup (`doctor`), in any conversation the host allows. Replaces the
   * `owner` check. Decide from the verified `auth`, never from message text. The work itself
   * always runs with the configured service credentials, never the caller's. While other people's messages steer the caller's turn, these
   * operations refuse without asking.
   */
  authorize?: (request: AccessRequest) => boolean | Promise<boolean>;
  models: { analyst: RoleModel; maintainer: RoleModel };

  credentials?: { github?: () => Promise<string>; vercel?: () => Promise<string> };

  /** Private Blob by default; select Postgres explicitly with database or databaseUrl. */
  database?: "blob" | "postgres" | "vercel-postgres";
  databaseUrl?: () => string;
  privacy?: { retentionDays?: number; ledgerDays?: number; hmacSecret?: () => string };
  policy?: {
    mode?: "propose" | "ship";
    requiredChecks?: string[];
    protectedPaths?: string[];
    maxAttempts?: number;
    maxFiles?: number;
    maxBytes?: number;
  };

  /** Trusted release service outside candidate/build sandboxes; run eve CLI there. */
  release?: {
    deploy: (input: {
      sha: string;
      project: SelfImprovementOptions["project"];
      repository: SelfImprovementOptions["repository"];
    }) => Promise<void>;
  };
  verification?: {
    /** Trusted commands outside the candidate; defaults to existing test/typecheck/build scripts. */
    commands?: string[];

    /** Resolve isolated application credentials after deployment verification. The origin is the actual smoke destination, including a verified production alias. */
    authHeaders?: (
      environment: "production" | "preview",
      target?: Readonly<{ origin: string; deploymentId: string; sha: string }>,
    ) => Promise<Record<string, string>>;
    smoke?: {
      message: string;
      toolName: string;
      expectedOutput: unknown;
      /** Named agent mounted at `/eve/<agent>`. Omit for the default `/eve/v1` routes. */
      agent?: string;
      /** Create an idle session before sending the first message so the host can bind ownership. Defaults to a single POST. */
      createSessionFirst?: boolean;
    };
    /** Trusted independent evaluation for learned proposals. Return a frozen roster before evaluating. */
    recovery?: (input: {
      baseline: string;
      head: string;
      /** Fully qualified tool. Successes are retained per tool in the current installation. */
      target: string;
      previousHeads: readonly string[];
      /** Last sealed roster for this tool, including any earlier experiments within ledger retention. */
      previous?: { head: string; seal: string; count: number };
      preview: Deployment;
    }) => Promise<RecoveryPanel>;
    change?: (input: {
      baseline: string;
      candidate: Candidate;
      preview: Deployment;
    }) => Promise<ChangeProof>;
    runtime?: (input: { deployment: Deployment; baseline?: Deployment }) => Promise<RuntimeProof>;

    /** Independent idempotent release-delivery proof; absent means messaging was not verified. */
    delivery?: (input: { id: string; deployment: Deployment }) => Promise<Receipt>;
    publisher?: (input: { sha: string; deployment: Deployment }) => Promise<Check>;
  };

  /** Optional host-provided findings (for example thumbs-down feedback or online evals) merged into ranking. */
  signals?: (window: Window) => Promise<Finding[]>;

  telemetry?: {
    /** Opt into private, weekly chat friction counts. Separate from cycle ranking and delivery. */
    friction?: FrictionOptions;
    /**
     * Derives content-free attributes for each settled tool call, such as a subcommand, exit
     * code, status or error category, and whether its returned result reports a failure. Return
     * only short enums, identifiers of capabilities and counts; never prompts, arguments, outputs,
     * file paths, messages or personal data. Runs synchronously in the observation hook; it must
     * not perform I/O. Without it, a numeric `exitCode` and short `status` in the output are kept,
     * and a non-zero `exitCode` marks the call degraded.
     */
    classify?: (call: ToolCallFacts) => ToolCallClassification | undefined;
    /**
     * Read the Agent Runs trace of up to `maxRuns` recent runs per cycle (default 200) with the
     * configured Vercel credential, `concurrency` at a time (default 6), and keep only
     * content-free aggregates: run, turn and tool-call statuses, error codes, finish reasons,
     * step counts, decision outcomes, durations and token usage. Messages, reasoning, tool inputs
     * and outputs are discarded as each trace is read and are never stored. Off unless set.
     */
    traces?: { maxRuns?: number; concurrency?: number };
    /**
     * Review completed text exchanges with an eve decision model at turn settlement. Off unless
     * set. Sends the request and final reply to the model and retains only fixed labels.
     * `sampleRate` is the fraction of eligible turns to review (default 1).
     */
    transcripts?: {
      model: string;
      sampleRate?: number;
      /** Opt in private callers to bounded follow-up classification and aggregate reporting to cycle readers. */
      includeFollowUps?: FrictionOptions["include"];
      /** Strip channel wrappers or skip the review by returning undefined. Runs locally before model I/O. */
      selectRequest?: (input: {
        channel: string;
        caller: NonNullable<AccessRequest["auth"]["current"]>;
        text: string;
      }) => string | undefined;
    };
  };

  /** Reports through the host bot/connector with a stable idempotency ID and confirmed receipt. */
  report?: (report: Report) => Promise<Receipt>;
}
export interface HostedRunner {
  checkout(sandbox: SandboxSession, sha: string): Promise<void>;
  verify(candidate: Candidate): Promise<Check[]>;
  deploy(sha: string): Promise<void>;
}
