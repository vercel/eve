import {
  evaluateSemanticErrorRules,
  type SemanticErrorRule,
  type SemanticErrorSummary,
} from "./rule.js";
import { extractErrorSignals, type ErrorSignals } from "./signals.js";
import { MODEL_PROVIDER_RULES } from "./rules/model-provider.js";
import { SYSTEM_RULES } from "./rules/system.js";

export { extractErrorSignals, type ErrorLink, type ErrorSignals } from "./signals.js";
export type { LinkPredicate, SemanticErrorRule, SemanticErrorSummary } from "./rule.js";

const CORE_RULES: readonly SemanticErrorRule[] = [...MODEL_PROVIDER_RULES, ...SYSTEM_RULES];
const DOMAIN_RULES: SemanticErrorRule[] = [];

export function registerSemanticErrorRules(rules: readonly SemanticErrorRule[]): () => void {
  const added = rules.filter((rule) => !DOMAIN_RULES.some((existing) => existing.id === rule.id));
  DOMAIN_RULES.push(...added);
  return () => {
    for (const rule of added) {
      const idx = DOMAIN_RULES.indexOf(rule);
      if (idx >= 0) DOMAIN_RULES.splice(idx, 1);
    }
  };
}

export function summarizeKnownErrorSignals(signals: ErrorSignals): SemanticErrorSummary | null {
  return (
    evaluateSemanticErrorRules(DOMAIN_RULES, signals) ??
    evaluateSemanticErrorRules(CORE_RULES, signals)
  );
}

export function summarizeKnownError(error: unknown): SemanticErrorSummary | null {
  return summarizeKnownErrorSignals(extractErrorSignals(error));
}
