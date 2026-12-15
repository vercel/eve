import type { CompactionOptions, ReasoningLevel } from "../core/harness.ts";
import type { JobResult } from "../core/result.ts";
import type { TaskSelection } from "../options.ts";
import type { JobStatus } from "../jobs-registry.ts";

export interface StartJobRequest {
  readonly job: string;
  readonly harness: string;
  readonly model: string;
  readonly eve: string;
  readonly agent?: string;
  readonly dataset?: string;
  readonly cohort?: string;
  readonly tasks?: readonly string[];
  readonly taskDirs?: readonly string[];
  readonly attempts: number;
  readonly concurrency: number;
  readonly nativeBuild: boolean;
  readonly reasoning: ReasoningLevel;
  readonly compaction?: CompactionOptions;
  readonly selection: TaskSelection;
}

export interface JobBackend {
  has(job: string): Promise<boolean>;
  start(request: StartJobRequest): Promise<void>;
  status(job: string): Promise<JobStatus | undefined>;
  result(job: string): Promise<JobResult | undefined>;
  cancel(job: string): Promise<boolean | undefined>;
}

export class UnsupportedRemoteInputError extends Error {}
