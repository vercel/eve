/** Outcome of prewarming an existing session without starting a model turn. */
export type PrewarmSessionResult = {
  readonly status: "ready" | "accepted" | "unsupported" | "no_active_session";
};

export interface PrewarmResponse {
  readonly ok: true;
  readonly status: PrewarmSessionResult["status"];
}

const PREWARM_STATUSES = new Set<PrewarmSessionResult["status"]>([
  "ready",
  "accepted",
  "unsupported",
  "no_active_session",
]);

export function parsePrewarmResponse(payload: unknown): PrewarmResponse | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (
    record.ok !== true ||
    typeof record.status !== "string" ||
    !PREWARM_STATUSES.has(record.status as PrewarmSessionResult["status"])
  ) {
    return undefined;
  }
  return {
    ok: true,
    status: record.status as PrewarmSessionResult["status"],
  };
}
