import { hasCause, statusCategories } from "./classify.js";
import { digest } from "./config.js";
import { retryOutcomes, blocked, isFailure } from "./retries.js";
import type { Finding, FindingEvidence, Observation } from "./types.js";

export function significantGap(unclassified: number, failures: number): boolean {
  return unclassified >= 5 && unclassified * 4 >= failures;
}

export function unexplained(o: Observation): boolean {
  return !hasCause(o.attributes?.errorCategory, o.error?.code);
}

const root = (o: Observation) => o.delegated?.root ?? o.session;

function family(o: Observation) {
  const a = o.attributes ?? {};
  const operation = [
    o.target,
    a.service,
    a.capability,
    a.program,
    a.subcommand,
    a.flags,
    a.apiFamily,
    a.apiMethod,
  ];
  const signal = o.diagnostic
    ? ["code", o.diagnostic.field, o.diagnostic.key]
    : ["result", a.failure, a.exitCode, a.status, a.errorShape, a.errorTextMissing, o.outcome];
  return digest(["classification", operation, signal]).slice(0, 24);
}

function grouped(calls: readonly Observation[]) {
  const groups = new Map<string, Observation[]>();
  for (const call of calls) {
    if (call.kind !== "tool" || !isFailure(call)) continue;
    const id = family(call);
    const group = groups.get(id) ?? [];
    group.push(call);
    groups.set(id, group);
  }
  return groups;
}

export function studyFailures(calls: readonly Observation[], prior?: readonly Observation[]) {
  const totals = new Map<string, { unknown: number; failures: number }>();
  for (const call of calls) {
    if (call.kind !== "tool" || !isFailure(call)) continue;
    const total = totals.get(call.target) ?? { unknown: 0, failures: 0 };
    total.failures++;
    if (unexplained(call)) total.unknown++;
    totals.set(call.target, total);
  }
  const retries = retryOutcomes(calls);
  const cases = new Map<string, NonNullable<FindingEvidence["failureCase"]>>();
  const findings: Finding[] = [];
  const baseline = prior && grouped(prior);
  let candidates = 0;
  for (const [id, group] of grouped(calls)) {
    const unknown = group.filter(unexplained);
    if (unknown.length < 5) continue;
    const roots = new Set(unknown.map(root)).size;
    if (roots < 2) continue;
    const target = unknown[0]!.target;
    const total = totals.get(target)!;
    const history = baseline && (baseline.get(id) ?? []);
    const field = unknown[0]!.diagnostic?.field;
    const probe = (code: string) => (field === "error.code" ? { error: { code } } : { code });
    const candidate = field && history && learnCategory(history, group);
    if (candidate) candidates++;
    cases.set(id, {
      unknowns: unknown.length,
      roots,
      repeatedFailures: unknown.filter((o) => retries.repeatedFailures.has(o)).length,
      recovered: unknown.filter((o) => retries.recovered.has(o)).length,
      ...(history && { priorUnknowns: history.filter(unexplained).length }),
      ...(field && { probes: { example: probe("EXAMPLE_CODE"), control: probe("OTHER_CODE") } }),
      ...(candidate && { candidate }),
    });
    if (!significantGap(total.unknown, total.failures)) continue;
    findings.push({
      id,
      target,
      metric: "classification",
      count: unknown.length,
      samples: total.failures,
      principals: new Set(unknown.map((o) => o.principal)).size,
      summary: `${unknown.length}/${total.failures} tool failures share an unexplained diagnostic across ${roots} root sessions`,
    });
  }
  return {
    cases,
    findings,
    summary: {
      recurring: cases.size,
      candidates,
      retried: retries.retried.size,
      repeatedFailures: retries.repeatedFailures.size,
      recovered: retries.recovered.size,
      blocked: calls.filter(blocked).length,
    },
  };
}

function learnCategory(prior: Observation[], current: Observation[]) {
  let category: string | undefined;
  const training = new Set<string>();
  const validation = new Set<string>();
  const seen = new Set(prior.map(root));
  for (const window of [prior, current]) {
    for (const o of window) {
      if (o.diagnostic?.conflicting) return;
      const status = o.diagnostic?.status;
      if (status === undefined) continue;
      const label = statusCategories.get(status);
      if (!label || o.attributes?.errorCategory !== label || (category && category !== label))
        return;
      category = label;
      if (window === prior) training.add(root(o));
      else if (!seen.has(root(o))) validation.add(root(o));
    }
  }
  if (!category || training.size < 3 || validation.size < 2) return;
  for (const o of [...prior, ...current]) {
    const other = o.attributes?.errorCategory;
    if (other && other !== "other" && other !== category) return;
  }
  return { category, trainingRoots: training.size, validationRoots: validation.size };
}
