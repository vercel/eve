import type { GoalCriteria, GoalVerdict } from "./goal-progress-criteria.ts";
import type {
  GoalAttempt,
  GoalBaseline,
  GoalCompleted,
  GoalFailed,
  GoalHeartbeat,
  GoalOpened,
  GoalStateValue,
} from "./goal-progress-lifecycle.ts";
import {
  formatGoalProgressBlock,
  validateGoalProgressBlock,
  type GoalContract,
  type GoalDecision,
  type GoalExperiment,
  type GoalMetric,
  type GoalProgressEventSchemaName,
  type GoalProgressSchemaName,
  type GoalSpend,
  type GoalState,
} from "./goal-progress-core.ts";

export const GOAL_TERMINAL_STATES: ReadonlySet<GoalStateValue> = new Set([
  "completed",
  "failed",
  "canceled",
]);
export const GOAL_TERMINAL_SCHEMAS: ReadonlySet<GoalProgressSchemaName> = new Set([
  "goal.completed",
  "goal.failed",
]);

export function isTerminalGoalEvent(schema: string, data?: Record<string, unknown>): boolean {
  if (GOAL_TERMINAL_SCHEMAS.has(schema as GoalProgressSchemaName)) return true;
  if (schema === "goal.state" && typeof data?.state === "string") {
    return GOAL_TERMINAL_STATES.has(data.state as GoalStateValue);
  }
  return false;
}

export function goalProgressLabels(
  slug: string,
  schema: GoalProgressSchemaName,
  seq: number,
  data?: Record<string, unknown>,
): Record<string, string> {
  const labels: Record<string, string> = {
    "goal.slug": slug,
    "goal.event": `${schema}@1`,
    "goal.seq": String(seq),
  };
  if (schema === "goal.state" && typeof data?.state === "string") {
    labels["goal.state"] = data.state;
  } else if (schema === "goal.completed") {
    labels["goal.state"] = "completed";
  } else if (schema === "goal.failed") {
    labels["goal.state"] = "failed";
  } else if (schema === "goal.heartbeat" && typeof data?.state === "string") {
    labels["goal.state"] = data.state;
  }
  return labels;
}

export type GoalProgressPostPayload = {
  text: string;
  labels: Record<string, string>;
  schema: GoalProgressEventSchemaName;
  version: 1;
  seq: number;
  data: Record<string, unknown>;
};

export type HeartbeatHandle = {
  stop: () => void;
};

export type HeartbeatScheduler = {
  every: (fn: () => void, ms: number) => HeartbeatHandle;
};

const defaultHeartbeatScheduler: HeartbeatScheduler = {
  every(fn, ms) {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  },
};

export type GoalProgressEmitterOptions = {
  goal: string;
  post: (payload: GoalProgressPostPayload) => Promise<void> | void;
  heartbeatIntervalMs?: number;
  getHeartbeatData?: () =>
    | Omit<GoalHeartbeat, "goal" | "seq" | "at">
    | Promise<Omit<GoalHeartbeat, "goal" | "seq" | "at">>;
  onHeartbeatError?: (error: unknown) => void;
  now?: () => Date;
  startSeq?: number;
  scheduler?: HeartbeatScheduler;
};

type EventDataMap = {
  "goal.state": Omit<GoalState, "goal" | "seq" | "at">;
  "goal.contract": Omit<GoalContract, "goal" | "seq" | "at">;
  "goal.criteria": Omit<GoalCriteria, "goal" | "seq" | "at">;
  "goal.verdict": Omit<GoalVerdict, "goal" | "seq" | "at">;
  "goal.experiment": Omit<GoalExperiment, "goal" | "seq" | "at">;
  "goal.metric": Omit<GoalMetric, "goal" | "seq" | "at">;
  "goal.decision": Omit<GoalDecision, "goal" | "seq" | "at">;
  "goal.spend": Omit<GoalSpend, "goal" | "seq" | "at">;
  "goal.opened": Omit<GoalOpened, "goal" | "seq" | "at">;
  "goal.baseline": Omit<GoalBaseline, "goal" | "seq" | "at">;
  "goal.attempt": Omit<GoalAttempt, "goal" | "seq" | "at">;
  "goal.heartbeat": Omit<GoalHeartbeat, "goal" | "seq" | "at">;
  "goal.completed": Omit<GoalCompleted, "goal" | "seq" | "at">;
  "goal.failed": Omit<GoalFailed, "goal" | "seq" | "at">;
};

export class GoalProgressEmitter {
  readonly goal: string;
  private seq: number;
  private closed = false;
  private heartbeatHandle: HeartbeatHandle | null = null;
  private heartbeatInFlight = false;
  private readonly startedAtMs: number;
  private readonly post: GoalProgressEmitterOptions["post"];
  private readonly heartbeatIntervalMs: number;
  private readonly getHeartbeatData?: GoalProgressEmitterOptions["getHeartbeatData"];
  private readonly onHeartbeatError?: GoalProgressEmitterOptions["onHeartbeatError"];
  private readonly now: () => Date;
  private readonly scheduler: HeartbeatScheduler;

  constructor(options: GoalProgressEmitterOptions) {
    if (!options.goal.trim()) {
      throw new Error("GoalProgressEmitter requires a non-empty goal slug.");
    }
    this.goal = options.goal;
    this.post = options.post;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 60_000;
    this.getHeartbeatData = options.getHeartbeatData;
    this.onHeartbeatError = options.onHeartbeatError;
    this.now = options.now ?? (() => new Date());
    this.scheduler = options.scheduler ?? defaultHeartbeatScheduler;
    this.seq = options.startSeq ?? 0;
    this.startedAtMs = this.now().getTime();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isHeartbeatActive(): boolean {
    return this.heartbeatHandle !== null;
  }

  async emit<S extends GoalProgressEventSchemaName>(
    schema: S,
    data: EventDataMap[S],
    summary?: string,
  ): Promise<GoalProgressPostPayload> {
    if (this.closed) {
      throw new Error(`Cannot emit "${schema}@1" for goal "${this.goal}" after a terminal event.`);
    }
    if ((schema as string) === "goal.request") {
      throw new Error('Schema "goal.request" is only valid on kickoff threads, not /events.');
    }
    const nextSeq = this.seq + 1;
    const candidate = {
      ...(data as Record<string, unknown>),
      goal: this.goal,
      seq: nextSeq,
      at: this.now().toISOString(),
    };
    const checked = validateGoalProgressBlock(schema, 1, candidate);
    if (!checked.ok) {
      throw new Error(checked.message);
    }
    const fullData = checked.block.data as Record<string, unknown>;
    const text = formatGoalProgressBlock(schema, 1, fullData, summary ?? `${schema}@1 #${nextSeq}`);
    const labels = goalProgressLabels(this.goal, schema, nextSeq, fullData);
    const terminal = isTerminalGoalEvent(schema, fullData);
    const payload: GoalProgressPostPayload = {
      text,
      labels,
      schema,
      version: 1,
      seq: nextSeq,
      data: fullData,
    };
    await this.post(payload);
    this.seq = nextSeq;
    if (terminal) {
      this.closed = true;
      this.stopHeartbeat();
    }
    return payload;
  }

  startHeartbeat(intervalMs = this.heartbeatIntervalMs): void {
    if (this.closed || this.heartbeatHandle !== null || intervalMs <= 0) return;
    this.heartbeatHandle = this.scheduler.every(() => {
      if (this.closed || this.heartbeatInFlight) return;
      this.heartbeatInFlight = true;
      void this.tickHeartbeat()
        .catch((error) => {
          this.onHeartbeatError?.(error);
        })
        .finally(() => {
          this.heartbeatInFlight = false;
        });
    }, intervalMs);
  }

  stopHeartbeat(): void {
    if (this.heartbeatHandle !== null) {
      this.heartbeatHandle.stop();
      this.heartbeatHandle = null;
    }
  }

  private async tickHeartbeat(): Promise<void> {
    if (this.closed) return;
    const elapsedSec = Math.max(0, Math.round((this.now().getTime() - this.startedAtMs) / 1000));
    const extra = this.getHeartbeatData
      ? await this.getHeartbeatData()
      : { state: "running" as const, elapsedSec };
    if (this.closed) return;
    await this.emit("goal.heartbeat", { elapsedSec, ...extra }, `Heartbeat (${extra.state})`);
  }

  opened(data: EventDataMap["goal.opened"], summary?: string) {
    return this.emit("goal.opened", data, summary);
  }

  baseline(data: EventDataMap["goal.baseline"], summary?: string) {
    return this.emit("goal.baseline", data, summary);
  }

  attempt(data: EventDataMap["goal.attempt"], summary?: string) {
    return this.emit("goal.attempt", data, summary);
  }

  heartbeat(data: EventDataMap["goal.heartbeat"], summary?: string) {
    return this.emit("goal.heartbeat", data, summary);
  }

  completed(data: EventDataMap["goal.completed"], summary?: string) {
    return this.emit("goal.completed", data, summary);
  }

  failed(data: EventDataMap["goal.failed"], summary?: string) {
    return this.emit("goal.failed", data, summary);
  }
}

export function createGoalProgressEmitter(
  options: GoalProgressEmitterOptions,
): GoalProgressEmitter {
  return new GoalProgressEmitter(options);
}
