import type { HealthResult } from "./health-types.js";

export type HealthValidationResult =
  | { readonly success: true; readonly data: HealthResult }
  | { readonly success: false; readonly issues: readonly string[] };

const HEALTH_KEYS = new Set(["ok", "status", "workflowId"]);

export function parseHealthResult(payload: unknown): HealthValidationResult {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { success: false, issues: ["Expected object"] };
  }
  const record = payload as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of Object.keys(record)) {
    if (!HEALTH_KEYS.has(key)) {
      issues.push(`Unrecognized key: "${key}"`);
    }
  }
  if (record.ok !== true) {
    issues.push("ok: Expected true");
  }
  if (record.status !== "ready") {
    issues.push('status: Expected "ready"');
  }
  if (typeof record.workflowId !== "string" || record.workflowId.length === 0) {
    issues.push("workflowId: Expected non-empty string");
  }
  if (issues.length > 0) {
    return { success: false, issues };
  }
  return {
    success: true,
    data: {
      ok: true,
      status: "ready",
      workflowId: record.workflowId as string,
    },
  };
}

export type { HealthResult } from "./health-types.js";
