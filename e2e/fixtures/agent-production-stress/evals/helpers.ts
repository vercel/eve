import type { EveEvalContext, EveEvalSession, EveEvalTurn } from "eve/evals";

import {
  FIXTURE_NAME,
  PERFORMANCE_LOG_PREFIX,
  TELEMETRY_DUMP_MARKER,
  type ProductionScenario,
} from "../agent/lib/scenarios";
import type { StepPhaseDurations, StepTelemetryRecord } from "../agent/lib/telemetry";

export interface TelemetryDump {
  readonly observerCounts: Record<string, number>;
  readonly steps: readonly StepTelemetryRecord[];
}

export interface RecordedTurnSample {
  readonly durationMs: number;
  readonly kind: string;
  readonly turnId?: string;
  readonly turnNumber: number;
}

export interface EmittedStressSample {
  readonly durationMs: number;
  readonly kind: string;
  readonly phases?: Record<string, number>;
  readonly turnNumber: number;
}

export function extractTurnId(result: Pick<EveEvalTurn, "events">): string | undefined {
  for (const event of result.events) {
    if (event.type === "turn.started" && typeof event.data.turnId === "string") {
      return event.data.turnId;
    }
  }
  return undefined;
}

export async function fetchDurableTelemetry(session: EveEvalSession): Promise<TelemetryDump> {
  const dumpTurn = await session.send(TELEMETRY_DUMP_MARKER);
  const ok = dumpTurn.expectOk();
  const parsed = JSON.parse(ok.reply ?? "{}") as Partial<TelemetryDump>;
  return {
    observerCounts: parsed.observerCounts ?? {},
    steps: Array.isArray(parsed.steps) ? parsed.steps : [],
  };
}

function sumPhases(steps: readonly StepTelemetryRecord[]): Record<string, number> {
  const totals: Record<string, number> = {};
  const keys: readonly (keyof StepPhaseDurations)[] = [
    "model",
    "tools",
    "instructions",
    "turnContext",
    "request",
    "compact",
    "call",
  ];
  for (const step of steps) {
    for (const key of keys) {
      const value = step.phases[key];
      if (typeof value === "number" && Number.isFinite(value)) {
        totals[key] = Number(((totals[key] ?? 0) + value).toFixed(3));
      }
    }
  }
  return totals;
}

export function attachPhasesToSamples(
  samples: readonly RecordedTurnSample[],
  steps: readonly StepTelemetryRecord[],
): EmittedStressSample[] {
  const byTurnId = new Map<string, StepTelemetryRecord[]>();
  const orderedGroups: StepTelemetryRecord[][] = [];
  for (const step of steps) {
    let group = byTurnId.get(step.turnId);
    if (group === undefined) {
      group = [];
      byTurnId.set(step.turnId, group);
      orderedGroups.push(group);
    }
    group.push(step);
  }

  return samples.map((sample, index) => {
    const matched =
      (sample.turnId !== undefined ? byTurnId.get(sample.turnId) : undefined) ??
      orderedGroups[index];
    const phases = matched !== undefined && matched.length > 0 ? sumPhases(matched) : undefined;
    return {
      durationMs: Number(sample.durationMs.toFixed(3)),
      kind: sample.kind,
      ...(phases !== undefined && Object.keys(phases).length > 0 && { phases }),
      turnNumber: sample.turnNumber,
    };
  });
}

export function emitProductionStressMetric(
  t: EveEvalContext,
  input: {
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly samples: readonly EmittedStressSample[];
    readonly scenario: ProductionScenario;
    readonly sessionId: string;
  },
): void {
  t.log(
    `${PERFORMANCE_LOG_PREFIX}${JSON.stringify({
      fixture: FIXTURE_NAME,
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      samples: input.samples,
      scenario: input.scenario,
      schemaVersion: 2,
      sessionId: input.sessionId,
      unit: "milliseconds",
    })}`,
  );
}
