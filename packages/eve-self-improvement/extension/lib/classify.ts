import type { Config } from "./config.js";
import type { ObservationAttributes, ToolCallClassification, ToolCallFacts } from "./types.js";

const MAX_ATTRIBUTES = 16;
const MAX_VALUE_LENGTH = 100;
const attributeKey = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const statusValue = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
export const errorIdentifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function printable(text: string): string {
  let result = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    result += code < 32 || code === 127 ? " " : character;
  }
  return result;
}

export function errorIdentity(error: { name?: unknown; code?: unknown }): {
  name?: string;
  code: string;
} {
  const valid = (value: unknown): value is string =>
    typeof value === "string" && errorIdentifier.test(value);
  return {
    ...(valid(error.name) && { name: error.name }),
    code: valid(error.code) ? error.code : "unrecognized",
  };
}

export function defaultClassification(facts: ToolCallFacts): ToolCallClassification {
  const output = record(facts.output);
  const attributes: ObservationAttributes = {};
  let degraded: boolean | undefined;
  if (typeof output?.exitCode === "number" && Number.isInteger(output.exitCode)) {
    attributes.exitCode = output.exitCode;
    degraded = output.exitCode !== 0;
  }
  if (typeof output?.status === "string" && statusValue.test(output.status))
    attributes.status = output.status;
  return { attributes, ...(degraded !== undefined && { degraded }) };
}

export function sanitizeAttributes(value: unknown): ObservationAttributes | undefined {
  const source = record(value);
  if (!source) return undefined;
  const result: ObservationAttributes = {};
  let kept = 0;
  for (const [key, raw] of Object.entries(source)) {
    if (kept >= MAX_ATTRIBUTES) break;
    if (!attributeKey.test(key)) continue;
    if (typeof raw === "boolean") result[key] = raw;
    else if (typeof raw === "number" && Number.isFinite(raw)) result[key] = raw;
    else if (typeof raw === "string") {
      const text = printable(raw).trim();
      if (!text) continue;
      result[key] = text.slice(0, MAX_VALUE_LENGTH);
    } else continue;
    kept++;
  }
  return kept ? result : undefined;
}

export function classifyCall(
  c: Config,
  facts: ToolCallFacts,
): { attributes?: ObservationAttributes; degraded?: boolean; failed: boolean } {
  const base = defaultClassification(facts);
  let host: ToolCallClassification | undefined;
  let failed = false;
  if (c.telemetry.classify) {
    try {
      host = c.telemetry.classify(facts);
    } catch {
      failed = true;
    }
  }
  const attributes = sanitizeAttributes({ ...base.attributes, ...host?.attributes });
  const degraded = typeof host?.degraded === "boolean" ? host.degraded : base.degraded;
  return {
    ...(attributes && { attributes }),
    ...(degraded !== undefined && { degraded }),
    failed,
  };
}
