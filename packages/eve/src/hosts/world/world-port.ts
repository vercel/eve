export interface WorldEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly correlationId?: string;
  readonly eventData?: Readonly<Record<string, unknown>>;
}

export interface WorldRunCreate {
  readonly allowReservedAttributes?: true;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly deploymentId: string;
  readonly executionContext: Record<string, unknown>;
  readonly input: Uint8Array;
  readonly startHook: { readonly token: string };
  readonly workflowName: string;
}

export type WorldEventCreate =
  | {
      readonly correlationId: string;
      readonly eventData: {
        readonly attempt: number;
        readonly inline: true;
        readonly input: Uint8Array;
        readonly stepName: string;
      };
      readonly eventType: "step_started";
      readonly specVersion: number;
    }
  | {
      readonly correlationId: string;
      readonly eventData: {
        readonly result: Uint8Array;
        readonly stepName?: string;
      };
      readonly eventType: "step_completed";
      readonly specVersion: number;
    }
  | {
      readonly eventData: WorldRunCreate;
      readonly eventType: "run_created";
      readonly specVersion: number;
    }
  | {
      readonly eventType: "run_started";
      readonly specVersion: number;
    }
  | {
      readonly eventData: {
        readonly output?: Uint8Array;
      };
      readonly eventType: "run_completed";
      readonly specVersion: number;
    }
  | {
      readonly eventData: {
        readonly error: Uint8Array;
        readonly errorCode?: string;
      };
      readonly eventType: "run_failed";
      readonly specVersion: number;
    }
  | {
      readonly correlationId: string;
      readonly eventData: {
        readonly metadata?: Uint8Array;
        readonly token: string;
      };
      readonly eventType: "hook_created";
      readonly specVersion: number;
    }
  | {
      readonly correlationId: string;
      readonly eventData: { readonly payload: Uint8Array; readonly token: string };
      readonly eventType: "hook_received";
      readonly specVersion: number;
    };

export interface WorldRun {
  readonly runId: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly deploymentId?: string;
  readonly status?: string;
  readonly encryptionPublicKey?: unknown;
  readonly executionContext?: Record<string, unknown>;
  readonly startHook?: { readonly token?: string };
}

export interface WorldPage<T> {
  readonly data: readonly T[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
}

export type WorldQueueHandler = (
  message: unknown,
  meta: { readonly deliveryCount?: number; readonly invocationStartedAt?: number },
) => Promise<unknown>;

export interface WorldQueueOptions {
  readonly delaySeconds?: number;
  readonly deploymentId?: string;
  readonly experimental_hold?: true | { readonly consumerGroup?: string };
  readonly idempotencyKey?: string;
  readonly routing?: "pin" | "follow";
  readonly specVersion?: number;
}

export interface WorldQueueResult {
  readonly experimental_hold?:
    | {
        readonly status: "held";
        consume(
          handler: () => Promise<{ readonly timeoutSeconds: number } | undefined>,
        ): Promise<void>;
      }
    | { readonly status: "not_held" };
}

export interface WorldPort {
  readonly specVersion?: number;
  readonly capabilities?: {
    readonly experimental_queueHold?: boolean;
    readonly inBandFence?: boolean;
    readonly queueFollowRouting?: boolean;
  };
  readonly events: {
    create(
      runId: string,
      data: WorldEventCreate,
      params?: {
        readonly eventCount?: number;
        readonly expectedSeqInBand?: number;
        readonly inBand?: boolean;
        readonly resumeId?: string;
      },
    ): Promise<{
      readonly event?: WorldEvent;
      readonly events?: readonly WorldEvent[];
      readonly hasMore?: boolean;
    }>;
    list(params: {
      readonly pagination: {
        readonly cursor?: string;
        readonly limit: number;
        readonly sortOrder: "asc" | "desc";
      };
      readonly resolveData: "all" | "none";
      readonly runId: string;
      readonly specVersion?: number;
    }): Promise<
      WorldPage<WorldEvent> & {
        readonly snapshot?: { readonly seq: number; readonly seqInBand: number };
      }
    >;
  };
  readonly hooks: {
    getByToken(token: string): Promise<{
      readonly hookId?: string;
      readonly metadata?: unknown;
      readonly runId: string;
      readonly token?: string;
    }>;
  };
  readonly runs: {
    get(runId: string, params: { readonly resolveData: "none" }): Promise<WorldRun>;
    list(params: {
      readonly pagination: { readonly cursor?: string; readonly limit: number };
      readonly resolveData: "none";
      readonly workflowName: string;
    }): Promise<WorldPage<WorldRun>>;
  };
  readonly steps: {
    get(runId: string, stepId: string): Promise<{ readonly input?: unknown }>;
  };
  readonly streams: {
    close(runId: string, name: string): Promise<void>;
    get(runId: string, name: string, startIndex?: number): Promise<ReadableStream<Uint8Array>>;
    getChunks(
      runId: string,
      name: string,
      options: { readonly cursor?: string; readonly limit: number },
    ): Promise<WorldPage<{ readonly data: Uint8Array }>>;
    getInfo(
      runId: string,
      name: string,
    ): Promise<{ readonly done?: boolean; readonly tailIndex: number }>;
    write(runId: string, name: string, chunk: Uint8Array): Promise<void>;
    writeMulti?(runId: string, name: string, chunks: Uint8Array[]): Promise<void>;
  };
  queue(topic: string, message: unknown, options?: WorldQueueOptions): Promise<WorldQueueResult>;
  createQueueHandler?(
    prefix: string,
    handler: WorldQueueHandler,
  ): (request: Request) => Promise<Response>;
  registerHandler?(prefix: string, handler: (request: Request) => Promise<Response>): void;
  registerRoute?(prefix: string, path: string): void;
  getDeploymentId?(): Promise<string | undefined>;
  resolveLatestDeploymentId?(): Promise<string | undefined>;
  getEncryptionKeyForRun?(
    runId: string,
    context?: { readonly deploymentId?: string },
  ): Promise<Uint8Array | undefined>;
  getRuntimeDeadline?(): Promise<Date | undefined>;
  createRunId?(options?: { readonly region?: string }): string;
  close?(): Promise<void> | void;
}
