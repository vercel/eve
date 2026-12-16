export interface WireEvent {
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>>;
  readonly scope?: Readonly<Record<string, string>>;
  readonly at?: string;
}

export function acceptV27Record(state: { cursor: number }, record: unknown): WireEvent[];
export function v27Boundary(event: WireEvent): boolean;
export function v27FinalMessage(events: readonly WireEvent[]): string | undefined;
export function v27Usage(events: readonly WireEvent[]):
  | {
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd?: number;
    }
  | undefined;
export function v27Metrics(
  events: readonly WireEvent[],
): { toolCallsPerTurn: number[] }[] | undefined;
export function v27Overhead(events: readonly WireEvent[]):
  | {
      firstStepInputTokens?: number;
      modelSteps: number;
      toolCalls: Record<string, number>;
    }
  | undefined;
export function v27Compaction(events: readonly WireEvent[]):
  | {
      count: number;
      failed: number;
      triggerTokens: number[];
      latencyMs: number[];
      postCompaction: { steps: number; inputTokens: number; cachedTokens: number };
      overflowErrors: number;
      malformedEvents: number;
    }
  | undefined;
