import { coreHost, resolvedCoreHost } from "#context/core-host.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { readEnv } from "#shared/node-runtime.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export function createLogger(namespace: string): Logger {
  return {
    debug: (m, f) => write("debug", namespace, m, f),
    error: (m, f) => {
      write("error", namespace, m, f);
      recordOnActiveSpan(m, f);
    },
    info: (m, f) => write("info", namespace, m, f),
    warn: (m, f) => write("warn", namespace, m, f),
  };
}

export function logError(
  logger: Logger,
  message: string,
  error: unknown,
  fields?: LogFields,
): string {
  const formatted = formatError(error);
  logger.error(message, { ...fields, error: formatted });
  return typeof formatted.errorId === "string" ? formatted.errorId : createErrorId();
}

export function createErrorId(): string {
  return crypto.randomUUID();
}

export function formatError(error: unknown, errorId?: string): JsonObject {
  const code = extractErrorCode(error);
  const name = extractErrorName(error);
  return {
    ...(code !== undefined && { code }),
    detail: inspectError(error),
    errorId: errorId ?? createErrorId(),
    message: extractErrorMessage(error),
    ...(name !== undefined && { name }),
  };
}

function extractErrorCode(error: unknown): string | number | undefined {
  const code = isObject(error) ? error.code : undefined;
  if (typeof code === "number" && Number.isFinite(code)) return code;
  return typeof code === "string" && /^[A-Za-z0-9_.:-]{1,64}$/u.test(code) ? code : undefined;
}

function extractErrorName(error: unknown): string | undefined {
  const name = error instanceof Error ? error.name : isObject(error) ? error.name : undefined;
  return isNonEmptyString(name) && name !== "Error" ? name : undefined;
}

function extractErrorMessage(error: unknown): string {
  if (error == null) return "unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.toString();
  if (isObject(error) && typeof error.message === "string") return error.message;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

export function formatErrorHint(event: {
  readonly message?: string;
  readonly details?: unknown;
}): string {
  const rawName = isObject(event.details) ? event.details.name : undefined;
  const name = isNonEmptyString(rawName) ? rawName : undefined;
  const msg = typeof event.message === "string" ? event.message.trim() : "";
  const shown = msg.length > 160 ? `${msg.slice(0, 159).trimEnd()}…` : msg;
  return name && shown ? ` (${name}: ${shown})` : name || shown ? ` (${name || shown})` : "";
}

function resolveThreshold(): number {
  const configured = readEnv("EVE_LOG_LEVEL")?.toLowerCase();
  return configured !== undefined && Object.hasOwn(LEVEL_SEVERITY, configured)
    ? LEVEL_SEVERITY[configured as LogLevel]
    : LEVEL_SEVERITY.info;
}

export function isLogLevelEnabled(level: LogLevel): boolean {
  return LEVEL_SEVERITY[level] >= resolveThreshold();
}

export interface LogRecord {
  readonly level: LogLevel;
  readonly namespace: string;
  readonly message: string;
  readonly fields?: JsonObject;
}

let logRecordSubscriber: ((record: LogRecord) => void) | undefined;

export function setLogRecordSubscriber(
  subscriber: ((record: LogRecord) => void) | undefined,
): void {
  logRecordSubscriber = subscriber;
}

function isFormattedErrorObject(value: unknown): value is {
  readonly code?: unknown;
  readonly errorId: string;
  readonly message: string;
  readonly name?: string;
} {
  return isObject(value) && typeof value.errorId === "string" && typeof value.message === "string";
}

function redactErrorObject(value: {
  readonly code?: unknown;
  readonly errorId: string;
  readonly name?: unknown;
}): JsonObject {
  const code = extractErrorCode(value);
  return {
    ...(code !== undefined && { code }),
    errorId: value.errorId,
    message: "[redacted]",
    ...(isNonEmptyString(value.name) && { name: value.name }),
  };
}

function write(level: LogLevel, namespace: string, message: string, fields?: LogFields): void {
  if (LEVEL_SEVERITY[level] < resolveThreshold()) return;
  const redactErrors = resolvedCoreHost().telemetry.redactsErrorContent?.() === true;
  const rendered = fields === undefined ? undefined : renderLogFields(fields, { redactErrors });
  if (logRecordSubscriber !== undefined) {
    try {
      logRecordSubscriber({
        level,
        message,
        namespace,
        ...(rendered !== undefined && { fields: rendered }),
      });
      return;
    } catch {}
  }
  const sink = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  const line = `[eve:${namespace}] ${message}`;
  if (rendered === undefined) sink(line);
  else sink(line, rendered);
}

export function renderLogFields(
  fields: LogFields,
  options?: { readonly redactErrors?: boolean },
): JsonObject {
  const redactErrors = options?.redactErrors === true;
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value instanceof Error) {
      const formatted = formatError(value);
      out[key] = redactErrors
        ? redactErrorObject({
            code: formatted.code,
            errorId: String(formatted.errorId),
            name: formatted.name,
          })
        : formatted;
    } else if (redactErrors && isFormattedErrorObject(value)) {
      out[key] = redactErrorObject(value);
    } else {
      out[key] = value as JsonValue;
    }
  }
  return out;
}

function recordOnActiveSpan(message: string, fields?: LogFields): void {
  resolvedCoreHost().telemetry.recordErrorOnActiveSpan(message, fields);
}

export function inspectError(error: unknown): string {
  return (
    coreHost().telemetry?.inspectError?.(error) ??
    (error instanceof Error
      ? String(error.stack ?? `${error.name}: ${error.message}`)
      : String(error))
  );
}
