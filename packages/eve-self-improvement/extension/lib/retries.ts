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
    const successes: { call: Observation; start: number; end: number }[] = [];
    for (const call of group) {
      if (isFailure(call) || !call.fingerprint) continue;
      const span = timedWindow(call);
      if (span) successes.push({ call, ...span });
    }
    if (!successes.length) continue;
    for (const call of group) {
      if (!isFailure(call) || recovered.has(call) || !call.fingerprint) continue;
      const span = timedWindow(call);
      if (!span) continue;
      if (
        successes.some(
          (s) => s.call.fingerprint !== call.fingerprint && span.end <= s.start && span.end < s.end,
        )
      )
        selfHealedAdjusted.add(call);
    }
  }
  for (const group of byRootSession.values()) {
    const successes: { call: Observation; start: number; end: number }[] = [];
    for (const call of group) {
      if (isFailure(call)) continue;
      const span = timedWindow(call);
      if (span) successes.push({ call, ...span });
    }
    if (!successes.length) continue;
    for (const call of group) {
      if (!isFailure(call) || recovered.has(call) || selfHealedAdjusted.has(call)) continue;
      const span = timedWindow(call);
      if (!span) continue;
      if (
        successes.some((s) => s.call.turn !== call.turn && span.end <= s.start && span.end < s.end)
      )
        recoveredAfterHuman.add(call);
    }
  }
  return { recovered, retried, repeatedFailures, selfHealedAdjusted, recoveredAfterHuman };
}
