import type { ScheduleOperation } from "#schedules/subscription.js";

const operations: Record<ScheduleOperation | "disable_current", true> = {
  create: true,
  get: true,
  list: true,
  update: true,
  enable: true,
  disable: true,
  disable_current: true,
  invoke: true,
  delete: true,
};

export function isScheduleCollectionTool(slot: string, name: string): boolean {
  const prefix = `${slot}__`;
  return name.startsWith(prefix) && Object.hasOwn(operations, name.slice(prefix.length));
}

export function scheduleCollectionToolPrefix(collection: string): string {
  return `schedule__${collection.replaceAll("/", "-")}`;
}

export function scheduleCollectionToolSlot(collection: {
  readonly name: string;
  readonly namedScope?: { readonly definition: string };
}): string {
  return scheduleCollectionToolPrefix(collection.namedScope?.definition ?? collection.name);
}
