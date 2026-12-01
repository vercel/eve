import type { SessionAuthContext } from "#channel/types.js";

export const SCHEDULE_APP_AUTH: SessionAuthContext = {
  attributes: {},
  authenticator: "app",
  principalId: "eve:app",
  principalType: "runtime",
};

/** Returns true when `auth` is the default app principal that schedules pass as `appAuth`. */
export function isScheduleAuth(auth: SessionAuthContext | null | undefined): boolean {
  return (
    auth?.authenticator === SCHEDULE_APP_AUTH.authenticator &&
    auth.principalId === SCHEDULE_APP_AUTH.principalId &&
    auth.principalType === SCHEDULE_APP_AUTH.principalType
  );
}
