import { timestamp, unavailable } from "./events.mjs";

/**
 * @typedef {{ key: string, start: object, end: object, startAt: number, endAt: number }} Interval
 * @typedef {{ status: "ready", intervals: Interval[] } | { status: "unavailable", reason: string }} Intervals
 */

/** Pair every announced key in capture order, closing abandoned work with
 * `closeOpen` when available. Only repeated announcements may use the earliest start. */
export function pairIntervals(
  starts,
  ends,
  { startKeys, endKeys, subject, repeatedStarts, closeOpen },
) {
  const opened = indexByKey(starts, startKeys, subject, repeatedStarts === "earliest");
  if (opened.status) return opened;
  const closed = indexByKey(ends, endKeys, subject, false);
  if (closed.status) return closed;

  const intervals = [];
  for (const [key, start] of opened) {
    const end = closed.get(key) ?? closeOpen?.(start);
    if (end === undefined) return unavailable(`${subject}-incomplete`);
    const startAt = timestamp(start);
    const endAt = timestamp(end);
    if (startAt === undefined || endAt === undefined) return unavailable("missing-timestamp");
    if (endAt < startAt) return unavailable("negative-duration");
    intervals.push({ key, start, end, startAt, endAt });
  }
  if ([...closed.keys()].some((key) => !opened.has(key)))
    return unavailable(`${subject}-start-missing`);
  return { status: "ready", intervals };
}

function indexByKey(events, keysOf, subject, keepEarliest) {
  const byKey = new Map();
  for (const event of events) {
    const keys = keysOf(event);
    if (!Array.isArray(keys) || keys.length === 0)
      return unavailable(`missing-${subject}-identity`);
    for (const key of keys) {
      if (typeof key !== "string" || key.length === 0)
        return unavailable(`missing-${subject}-identity`);
      const earlier = byKey.get(key);
      if (earlier === undefined) byKey.set(key, event);
      else if (!keepEarliest) return unavailable(`ambiguous-${subject}`);
      else if ((timestamp(event) ?? Infinity) < (timestamp(earlier) ?? Infinity))
        byKey.set(key, event);
    }
  }
  return byKey;
}

export function unionIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a.startAt - b.startAt);
  const merged = [];
  for (const { startAt, endAt } of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && startAt <= last.endAt) last.endAt = Math.max(last.endAt, endAt);
    else merged.push({ startAt, endAt });
  }
  return merged;
}

/**
 * Covered length of `intervals` that lies inside `within` and outside `excluding`.
 *
 * @param {readonly { startAt: number, endAt: number }[]} intervals
 * @param {{ within?: readonly { startAt: number, endAt: number }[], excluding?: readonly { startAt: number, endAt: number }[] }} [bounds]
 */
export function coveredLengthBetween(intervals, { within, excluding = [] } = {}) {
  let covered = unionIntervals(intervals);
  if (within !== undefined) covered = intersect(covered, unionIntervals(within));
  const removed = intersect(covered, unionIntervals(excluding));
  return lengthOf(covered) - lengthOf(removed);
}

function intersect(left, right) {
  const result = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const startAt = Math.max(left[i].startAt, right[j].startAt);
    const endAt = Math.min(left[i].endAt, right[j].endAt);
    if (startAt < endAt) result.push({ startAt, endAt });
    if (left[i].endAt < right[j].endAt) i += 1;
    else j += 1;
  }
  return result;
}

function lengthOf(disjoint) {
  return disjoint.reduce((total, { startAt, endAt }) => total + endAt - startAt, 0);
}
