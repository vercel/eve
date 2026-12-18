import type { Observation } from "./types.js";

export const blocked = (o: Observation) =>
  o.kind === "tool" && o.outcome === "failed" && o.repeatBlocked === true;
export const isFailure = (o: Observation) =>
  !blocked(o) && (o.outcome === "failed" || o.degraded === true);

export function retryOutcomes(calls: readonly Observation[]) {
  const recovered = new Set<Observation>();
  const retried = new Set<Observation>();
  const repeatedFailures = new Set<Observation>();
  const groups = new Map<string, Observation[]>();
  for (const call of calls) {
    if (call.kind !== "tool" || !call.fingerprint || blocked(call)) continue;
    const { target, session, turn, principal, fingerprint } = call;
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
  return { recovered, retried, repeatedFailures };
}
