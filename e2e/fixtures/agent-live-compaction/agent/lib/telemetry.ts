export interface CallTelemetryEntry {
  readonly step: number;
  readonly purpose: "turn" | "compaction";
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly estimatedInputTokens: number | undefined;
}

export interface CompactTelemetryEntry {
  readonly modelId: string;
  readonly contextWindowTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly tokens: number;
  readonly fixedTokens: number;
  readonly requested: boolean;
  readonly overflow: boolean;
}

export interface SessionTelemetry {
  readonly calls: CallTelemetryEntry[];
  readonly compactions: CompactTelemetryEntry[];
}

interface TelemetryStore {
  readonly sessions: Map<string, SessionTelemetry>;
  readonly liveCompactionSessions: Set<string>;
}

const TELEMETRY_STORE_KEY = Symbol.for("eve.e2e.agent-live-compaction.telemetry");

function store(): TelemetryStore {
  const holder = globalThis as Record<symbol, TelemetryStore | undefined>;
  let current = holder[TELEMETRY_STORE_KEY];
  if (current === undefined) {
    current = {
      sessions: new Map<string, SessionTelemetry>(),
      liveCompactionSessions: new Set<string>(),
    };
    holder[TELEMETRY_STORE_KEY] = current;
  }
  return current;
}

function entryFor(sessionId: string): SessionTelemetry {
  const { sessions } = store();
  let entry = sessions.get(sessionId);
  if (entry === undefined) {
    if (sessions.size >= 100) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    entry = { calls: [], compactions: [] };
    sessions.set(sessionId, entry);
  }
  return entry;
}

export function markLiveCompactionSession(sessionId: string): void {
  const { liveCompactionSessions } = store();
  if (liveCompactionSessions.size >= 100) {
    const oldest = liveCompactionSessions.values().next().value;
    if (oldest !== undefined) liveCompactionSessions.delete(oldest);
  }
  liveCompactionSessions.add(sessionId);
}

export function isLiveCompactionSession(sessionId: string): boolean {
  return store().liveCompactionSessions.has(sessionId);
}

export function recordCallTelemetry(sessionId: string, entry: CallTelemetryEntry): void {
  entryFor(sessionId).calls.push(entry);
}

export function recordCompactTelemetry(sessionId: string, entry: CompactTelemetryEntry): void {
  entryFor(sessionId).compactions.push(entry);
}

export function readSessionTelemetry(sessionId: string): SessionTelemetry {
  return store().sessions.get(sessionId) ?? { calls: [], compactions: [] };
}
