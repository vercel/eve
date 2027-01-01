import type { InstrumentationDecision } from "#shared/trace-policy.js";

export const INSTRUMENTATION_PRINCIPAL_TYPES = [
  "anonymous",
  "app",
  "local-dev",
  "none",
  "other",
  "runtime",
  "service",
  "unknown",
  "user",
] as const;

export type InstrumentationPrincipalType = (typeof INSTRUMENTATION_PRINCIPAL_TYPES)[number];

export function isInstrumentationPrincipalType(
  value: unknown,
): value is InstrumentationPrincipalType {
  return INSTRUMENTATION_PRINCIPAL_TYPES.some((type) => type === value);
}

export interface InstrumentationPrincipalSummary {
  readonly id?: string;
  readonly type: InstrumentationPrincipalType;
}

export function applyPrincipalTraceDecision(
  principal: InstrumentationPrincipalSummary | undefined,
  decision: InstrumentationDecision | undefined,
): InstrumentationPrincipalSummary | undefined {
  if (principal === undefined) return undefined;
  return principal.type !== "none" &&
    decision?.action === "record" &&
    decision.recordInputs &&
    decision.recordOutputs
    ? principal
    : { type: principal.type };
}
