import { createHash } from "node:crypto";
import type { ScheduleScopeValue } from "#schedules/subscription.js";

export function deriveEveScheduleQueueTopic(application: string): string {
  const normalized = application.trim();
  if (normalized.length === 0) throw new Error("Schedule application must not be empty.");
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 32);
  return `__eve_schedule_${digest}`;
}

export function deriveScheduleNamespace(
  application: string,
  collection: string,
  scope: ScheduleScopeValue,
): string {
  if (application.trim().length === 0) throw new Error("Schedule application must not be empty.");
  const digest = createHash("sha256")
    .update(JSON.stringify(["eve-schedule-namespace-v2", application, collection, scope]))
    .digest("base64url");
  return `eve-${digest}`;
}
