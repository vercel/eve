import type { Observation } from "./types.js";

export const blocked = (o: Observation) =>
  o.kind === "tool" && o.outcome === "failed" && o.repeatBlocked === true;
export const isFailure = (o: Observation) =>
  !blocked(o) && (o.outcome === "failed" || o.degraded === true);

function timedWindow(call: Observation): { start: number; end: number } | undefined {
  const executed = call.outcome === "completed" || call.outcome === "failed";
  const duration = call.durationMs;
  if (!executed || duration === undefined || !Number.isFinite(duration) || duration < 0)
    return undefined;
  return { start: call.at - duration, end: call.at };
}

function markLaterDistinctSuccess(
  failures: { call: Observation; end: number; key: string }[],
  successes: { start: number; end: number; key: string }[],
  target: Set<Observation>,
): void {
  if (!failures.length || !successes.length) return;
  failures.sort((a, b) => b.end - a.end);
  successes.sort((a, b) => b.start - a.start);
  let best1: { key: string; maxEnd: number } | undefined;
  let best2: { key: string; maxEnd: number } | undefined;
  const record = (key: string, end: number) => {
    if (best1 && best1.key === key) {
      if (end > best1.maxEnd) best1.maxEnd = end;
      return;
    }
    if (best2 && best2.key === key) {
      if (end > best2.maxEnd) {
        best2.maxEnd = end;
        if (best1 && best2.maxEnd > best1.maxEnd) [best1, best2] = [best2, best1];
      }
      return;
    }
    if (!best1 || end > best1.maxEnd) {
      best2 = best1;
      best1 = { key, maxEnd: end };
    } else if (!best2 || end > best2.maxEnd) {
      best2 = { key, maxEnd: end };
    }
  };
  let j = 0;
  for (const failure of failures) {
    while (j < successes.length && successes[j]!.start >= failure.end) {
      const s = successes[j++]!;
      record(s.key, s.end);
    }
    const candidate = best1 && best1.key !== failure.key ? best1 : best2;
    if (candidate && candidate.maxEnd > failure.end) target.add(failure.call);
  }
}

export function retryOutcomes(calls: readonly Observation[]) {
  const recovered = new Set<Observation>();
  const retried = new Set<Observation>();
  const repeatedFailures = new Set<Observation>();
  const selfHealedAdjusted = new Set<Observation>();
  const recoveredAfterHuman = new Set<Observation>();
  const groups = new Map<string, Observation[]>();
  const byTurn = new Map<string, Observation[]>();
  const byRootSession = new Map<string, Observation[]>();
  for (const call of calls) {
    if (call.kind !== "tool" || blocked(call)) continue;
    const { target, session, turn, principal, fingerprint } = call;
    const turnKey = JSON.stringify([target, session, turn, principal]);
    const turnGroup = byTurn.get(turnKey);
    if (turnGroup) turnGroup.push(call);
    else byTurn.set(turnKey, [call]);
    if (!call.delegated) {
      const sessionKey = JSON.stringify([target, session, principal]);
      const sessionGroup = byRootSession.get(sessionKey);
      if (sessionGroup) sessionGroup.push(call);
      else byRootSession.set(sessionKey, [call]);
    }
    if (!fingerprint) continue;
    const key = JSON.stringify([target, session, turn, principal, fingerprint]);
    const group = groups.get(key);
    if (group) group.push(call);
    else groups.set(key, [call]);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.at - a.at);
    let next: Observation | undefined;
    let earliestStart = Infinity;
    for (const [i, call] of group.entries()) {
      const earlier = group[i + 1];
      const duration = call.durationMs ?? -1;
      const timed = Number.isFinite(duration) && duration >= 0;
      const start = timed ? call.at - duration : call.at;
      const isolated =
        call.at <= earliestStart &&
        group[i - 1]?.at !== call.at &&
        (!earlier || (earlier.at < call.at && earlier.at <= start));
      earliestStart = Math.min(earliestStart, start);
      const executed = call.outcome === "completed" || call.outcome === "failed";
      if (!timed || !isolated || !executed) {
        next = undefined;
        continue;
      }
      if (next && isFailure(call)) {
        retried.add(call);
        if (isFailure(next)) repeatedFailures.add(call);
        else recovered.add(call);
      }
      next = call;
    }
  }
  for (const group of byTurn.values()) {
    const successes: { start: number; end: number; key: string }[] = [];
    const failures: { call: Observation; end: number; key: string }[] = [];
    for (const call of group) {
      if (!call.fingerprint) continue;
      const span = timedWindow(call);
      if (!span) continue;
      if (!isFailure(call)) successes.push({ ...span, key: call.fingerprint });
      else if (!recovered.has(call)) failures.push({ call, end: span.end, key: call.fingerprint });
    }
    markLaterDistinctSuccess(failures, successes, selfHealedAdjusted);
  }
  for (const group of byRootSession.values()) {
    const successes: { start: number; end: number; key: string }[] = [];
    const failures: { call: Observation; end: number; key: string }[] = [];
    for (const call of group) {
      const span = timedWindow(call);
      if (!span) continue;
      if (!isFailure(call)) successes.push({ ...span, key: call.turn });
      else if (!recovered.has(call) && !selfHealedAdjusted.has(call))
        failures.push({ call, end: span.end, key: call.turn });
    }
    markLaterDistinctSuccess(failures, successes, recoveredAfterHuman);
  }
  return { recovered, retried, repeatedFailures, selfHealedAdjusted, recoveredAfterHuman };
}
