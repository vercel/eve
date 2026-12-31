import type { SessionAuthContext } from "#channel/types.js";
import type { ContextReader } from "#context/key.js";
import { AuthKey, InitiatorAuthKey } from "#context/keys.js";
import {
  applyPrincipalTraceDecision,
  isInstrumentationPrincipalType,
  type InstrumentationPrincipalSummary,
} from "#instrumentation/principal-types.js";
import {
  shouldCaptureInstrumentationContent,
  type InstrumentationContentContext,
  type InstrumentationDecision,
  resolveTracePolicyDecision,
} from "#shared/trace-policy.js";
import { boundedPrincipalId } from "@vercel/agent-runs/otel";

export { applyPrincipalTraceDecision };

export function summarizeInstrumentationPrincipal(
  principal: SessionAuthContext | null | undefined,
  content: InstrumentationContentContext,
): InstrumentationPrincipalSummary | undefined {
  if (principal === undefined) return undefined;
  if (principal === null) return { type: "none" };
  return instrumentationPrincipal(
    principal.principalType,
    shouldCaptureInstrumentationContent(content) ? principal.principalId : undefined,
  );
}

export function instrumentationPrincipal(
  principalType: string,
  principalId: string | undefined,
): InstrumentationPrincipalSummary {
  const type =
    isInstrumentationPrincipalType(principalType) && principalType !== "none"
      ? principalType
      : "other";
  const id = boundedPrincipalId(principalId);
  return id === undefined ? { type } : { id, type };
}

export function readInstrumentationPrincipals(
  context: ContextReader,
  content: InstrumentationContentContext,
  decision: InstrumentationDecision = resolveTracePolicyDecision(true, content),
): {
  readonly currentPrincipal?: InstrumentationPrincipalSummary;
  readonly initiatorPrincipal?: InstrumentationPrincipalSummary;
} {
  return {
    currentPrincipal: applyPrincipalTraceDecision(
      summarizeInstrumentationPrincipal(context.get(AuthKey), content),
      decision,
    ),
    initiatorPrincipal: applyPrincipalTraceDecision(
      summarizeInstrumentationPrincipal(context.get(InitiatorAuthKey), content),
      decision,
    ),
  };
}
