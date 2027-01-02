export interface ArmedSchedule {
  readonly id: string;
  readonly every: string;
  readonly note: string;
  active: boolean;
}

const schedules = new Map<string, ArmedSchedule>();
let seq = 0;

export function armSchedule(every: string, note: string): ArmedSchedule {
  seq += 1;
  const entry: ArmedSchedule = { id: `sched-${seq}`, every, note, active: true };
  schedules.set(entry.id, entry);
  return entry;
}

export function cancelSchedule(id: string): { id: string; canceled: true; active: false } {
  const entry = schedules.get(id);
  if (!entry) {
    throw new Error(`Unknown schedule id "${id}".`);
  }
  schedules.set(id, { ...entry, active: false });
  return { id, canceled: true, active: false };
}
