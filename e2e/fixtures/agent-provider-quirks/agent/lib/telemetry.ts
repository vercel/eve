export type QuirkCase =
  | "cross-provider"
  | "length-continuation"
  | "error-cancel"
  | "media-compaction";

export interface CallRecord {
  readonly step: number;
  readonly purpose: "turn" | "compaction";
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly estimatedInputTokens: number | undefined;
}

export interface QuirkSessionTelemetry {
  readonly calls: CallRecord[];
}

interface QuirkStore {
  readonly modes: Map<string, QuirkCase>;
  readonly telemetry: Map<string, QuirkSessionTelemetry>;
}

const STORE_KEY = Symbol.for("eve.e2e.agent-provider-quirks.store");

function store(): QuirkStore {
  const holder = globalThis as Record<symbol, QuirkStore | undefined>;
  let current = holder[STORE_KEY];
  if (current === undefined) {
    current = {
      modes: new Map<string, QuirkCase>(),
      telemetry: new Map<string, QuirkSessionTelemetry>(),
    };
    holder[STORE_KEY] = current;
  }
  return current;
}

export function setSessionMode(sessionId: string, mode: QuirkCase): void {
  const { modes } = store();
  if (modes.size >= 100) {
    const oldest = modes.keys().next().value;
    if (oldest !== undefined) modes.delete(oldest);
  }
  modes.set(sessionId, mode);
}

export function getSessionMode(sessionId: string): QuirkCase | undefined {
  return store().modes.get(sessionId);
}

export function recordCall(sessionId: string, record: CallRecord): void {
  const { telemetry } = store();
  let entry = telemetry.get(sessionId);
  if (entry === undefined) {
    if (telemetry.size >= 100) {
      const oldest = telemetry.keys().next().value;
      if (oldest !== undefined) telemetry.delete(oldest);
    }
    entry = { calls: [] };
    telemetry.set(sessionId, entry);
  }
  entry.calls.push(record);
}

export function readTelemetry(sessionId: string): QuirkSessionTelemetry {
  return store().telemetry.get(sessionId) ?? { calls: [] };
}
