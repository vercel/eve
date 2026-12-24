import { eveGlobal } from "#shared/eve-global.js";

export interface LogTelemetrySink {
  inspectError?(error: unknown): string | undefined;
  recordErrorOnActiveSpan(message: string, fields?: Readonly<Record<string, unknown>>): void;
  redactsErrorContent?(): boolean;
}

const sinks = eveGlobal("eve.log-telemetry-sinks", () => new Map<string, LogTelemetrySink>());

export function setLogTelemetrySink(realm: string, sink: LogTelemetrySink | undefined): void {
  if (sink === undefined) sinks.delete(realm);
  else sinks.set(realm, sink);
}

export function logTelemetrySink(realm: string): LogTelemetrySink | undefined {
  return sinks.get(realm);
}
