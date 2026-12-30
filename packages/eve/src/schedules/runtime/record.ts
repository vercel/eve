import type { ScheduleRecord } from "#schedules/subscription.js";

export function scheduleDisplayName(name: string): string {
  return name.replace(
    /--(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|key-[0-9a-f]{32})$/u,
    "",
  );
}

export function projectScheduleRecord(record: ScheduleRecord): ScheduleRecord {
  return { ...record, displayName: scheduleDisplayName(record.name) };
}
