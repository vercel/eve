import type { ThreadSummary } from "#eve/types/thread";

interface ThreadGroup {
  id: string;
  label: string;
  items: ThreadSummary[];
}

/** Buckets by calendar day, newest first; anything older groups by month. */
const RECENT_BUCKETS = [
  { id: "today", label: "Today", maxAgeDays: 0 },
  { id: "yesterday", label: "Yesterday", maxAgeDays: 1 },
  { id: "last-week", label: "Last week", maxAgeDays: 7 },
  { id: "last-month", label: "Last month", maxAgeDays: 30 },
] as const;

function dayStart(timestamp: number) {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function useThreadGroups(threads: Ref<ThreadSummary[]> | ComputedRef<ThreadSummary[]>) {
  const groups = computed<ThreadGroup[]>(() => {
    const todayStart = dayStart(Date.now());
    const buckets = RECENT_BUCKETS.map((bucket) => ({ ...bucket, items: [] as ThreadSummary[] }));
    const older = new Map<string, ThreadSummary[]>();

    for (const thread of threads.value) {
      const ageDays = (todayStart - dayStart(thread.updatedAt)) / 86_400_000;
      const bucket = buckets.find((candidate) => ageDays <= candidate.maxAgeDays);

      if (bucket) {
        bucket.items.push(thread);
        continue;
      }

      const label = new Intl.DateTimeFormat(undefined, {
        month: "long",
        year: "numeric",
      }).format(new Date(thread.updatedAt));

      older.set(label, [...(older.get(label) ?? []), thread]);
    }

    const result: ThreadGroup[] = buckets
      .filter((bucket) => bucket.items.length > 0)
      .map(({ id, label, items }) => ({ id, label, items }));

    for (const label of [...older.keys()].sort((a, b) => b.localeCompare(a))) {
      result.push({ id: label, label, items: older.get(label) ?? [] });
    }

    return result;
  });

  return { groups };
}
