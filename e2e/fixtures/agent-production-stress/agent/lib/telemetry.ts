import {
  defineHarness,
  defineState,
  type EveModelMessage,
  type Harness,
} from "eve/experimental/harness";

import { extractPlainText, TELEMETRY_DUMP_MARKER } from "./scenarios";

export interface StepPhaseDurations {
  readonly call: number;
  readonly compact?: number;
  readonly instructions?: number;
  readonly model?: number;
  readonly request?: number;
  readonly tools?: number;
  readonly turnContext?: number;
}

export interface StepTelemetryRecord {
  readonly instructionCount: number;
  readonly messageCount: number;
  readonly modelId: string;
  readonly phases: StepPhaseDurations;
  readonly step: number;
  readonly toolCount: number;
  readonly turnId: string;
}

export interface DurableTelemetryState {
  readonly steps: readonly StepTelemetryRecord[];
}

export interface ProcessSessionTelemetry {
  readonly observerCounts: Record<string, number>;
  readonly steps: StepTelemetryRecord[];
}

export const telemetryState = defineState<DurableTelemetryState>("prod-stress.telemetry", () => ({
  steps: [],
}));

interface TelemetryStore {
  readonly activeStepPhases: Map<string, Record<string, number>>;
  readonly sessions: Map<string, ProcessSessionTelemetry>;
}

const TELEMETRY_STORE_KEY = Symbol.for("eve.e2e.agent-production-stress.telemetry");

function store(): TelemetryStore {
  const holder = globalThis as Record<symbol, TelemetryStore | undefined>;
  let current = holder[TELEMETRY_STORE_KEY];
  if (current === undefined) {
    current = {
      activeStepPhases: new Map(),
      sessions: new Map(),
    };
    holder[TELEMETRY_STORE_KEY] = current;
  }
  return current;
}

function phaseKey(sessionId: string, turnId: string | undefined): string {
  return `${sessionId}:${turnId ?? "active"}`;
}

function addPhaseDuration(
  sessionId: string,
  turnId: string | undefined,
  phase: keyof StepPhaseDurations,
  durationMs: number,
): void {
  const map = store().activeStepPhases;
  const key = phaseKey(sessionId, turnId);
  let bucket = map.get(key);
  if (bucket === undefined) {
    if (map.size >= 256) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    bucket = {};
    map.set(key, bucket);
  }
  bucket[phase] = (bucket[phase] ?? 0) + durationMs;
}

function takeStepPhases(
  sessionId: string,
  turnId: string | undefined,
  callMs: number,
): StepPhaseDurations {
  const map = store().activeStepPhases;
  const key = phaseKey(sessionId, turnId);
  const bucket = map.get(key) ?? map.get(phaseKey(sessionId, undefined)) ?? {};
  map.delete(key);
  map.delete(phaseKey(sessionId, undefined));
  const round = (value: number) => Number(value.toFixed(3));
  return {
    call: round(callMs),
    ...(bucket.compact !== undefined && { compact: round(bucket.compact) }),
    ...(bucket.instructions !== undefined && { instructions: round(bucket.instructions) }),
    ...(bucket.model !== undefined && { model: round(bucket.model) }),
    ...(bucket.request !== undefined && { request: round(bucket.request) }),
    ...(bucket.tools !== undefined && { tools: round(bucket.tools) }),
    ...(bucket.turnContext !== undefined && { turnContext: round(bucket.turnContext) }),
  };
}

function processSessionFor(sessionId: string): ProcessSessionTelemetry {
  const { sessions } = store();
  let entry = sessions.get(sessionId);
  if (entry === undefined) {
    if (sessions.size >= 100) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    entry = { observerCounts: {}, steps: [] };
    sessions.set(sessionId, entry);
  }
  return entry;
}

export function recordObserverEvent(
  sessionId: string,
  observerName: string,
  eventType: string,
): void {
  const counts = processSessionFor(sessionId).observerCounts;
  const key = `${observerName}:${eventType}`;
  counts[key] = (counts[key] ?? 0) + 1;
}

export function readProcessTelemetry(sessionId: string): ProcessSessionTelemetry {
  const entry = store().sessions.get(sessionId);
  if (entry === undefined) return { observerCounts: {}, steps: [] };
  return {
    observerCounts: { ...entry.observerCounts },
    steps: [...entry.steps],
  };
}

function isTelemetryDumpTurn(messages: readonly EveModelMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (entry?.role !== "user") continue;
    return extractPlainText(entry.content).includes(TELEMETRY_DUMP_MARKER);
  }
  return false;
}

export const telemetryHarness: Harness = defineHarness({
  async model(ctx, below) {
    if (ctx.purpose === "compaction") return await below();
    const started = performance.now();
    const result = await below();
    addPhaseDuration(ctx.session.id, ctx.turn?.id, "model", performance.now() - started);
    return result;
  },
  async selectTools(ctx, below) {
    const started = performance.now();
    const result = await below();
    addPhaseDuration(ctx.session.id, ctx.turn?.id, "tools", performance.now() - started);
    return result;
  },
  async instructions(ctx, below) {
    const started = performance.now();
    const result = await below();
    addPhaseDuration(ctx.session.id, ctx.turn?.id, "instructions", performance.now() - started);
    return result;
  },
  async turnContext(ctx, below) {
    const started = performance.now();
    const result = await below();
    addPhaseDuration(ctx.session.id, ctx.turn?.id, "turnContext", performance.now() - started);
    return result;
  },
  async request(ctx, below) {
    if (ctx.purpose === "compaction") return await below();
    const started = performance.now();
    const result = await below();
    addPhaseDuration(ctx.session.id, ctx.turn?.id, "request", performance.now() - started);
    return result;
  },
  async compact(ctx, below) {
    const started = performance.now();
    const result = await below();
    if (result !== undefined) {
      addPhaseDuration(ctx.session.id, ctx.turn?.id, "compact", performance.now() - started);
    }
    return result;
  },
  async call(ctx, below) {
    if (ctx.purpose === "compaction") {
      return await below();
    }

    const started = performance.now();
    const result = await below();
    const durationMs = performance.now() - started;

    const phases = takeStepPhases(ctx.sessionId, ctx.turnId, durationMs);
    if (!isTelemetryDumpTurn(ctx.request.messages)) {
      const record: StepTelemetryRecord = {
        instructionCount: ctx.request.instructions.length,
        messageCount: ctx.request.messages.length,
        modelId: ctx.model.id,
        phases,
        step: ctx.step,
        toolCount: Object.keys(ctx.request.tools).length,
        turnId: ctx.turnId,
      };
      telemetryState.update((current) => ({
        steps: [...current.steps, record],
      }));
      processSessionFor(ctx.sessionId).steps.push(record);
    }

    return result;
  },
});

export function createReadOnlyObserverHarness(observerName: string): Harness {
  return defineHarness({
    on: {
      "call.requested": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "call.requested");
      },
      "call.settled": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "call.settled");
      },
      "model.settled": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "model.settled");
      },
      "model.started": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "model.started");
      },
      "turn.settled": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "turn.settled");
      },
      "turn.started": (_event, ctx) => {
        recordObserverEvent(ctx.session.id, observerName, "turn.started");
      },
    },
  });
}
