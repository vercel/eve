import { expect, it } from "vitest";

import {
  WORKFLOW_ROLE_ENV,
  WORKFLOW_SERVICE_ROLE,
  WORKFLOW_WORKER_ROLE,
} from "#shared/postgres-chart.js";
import { areSchedulesDisabled, schedulesDisabledReason } from "./disabled.js";

it.each([
  [undefined, false],
  ["", false],
  ["0", false],
  ["false", false],
  ["yes", false],
  ["1", true],
  ["true", true],
  ["TrUe", true],
] as const)("interprets EVE_SCHEDULES_DISABLED=%s as disabled=%s", (value, disabled) => {
  expect(areSchedulesDisabled({ EVE_SCHEDULES_DISABLED: value })).toBe(disabled);
});

it.each([
  [WORKFLOW_SERVICE_ROLE, undefined],
  [WORKFLOW_WORKER_ROLE, `${WORKFLOW_ROLE_ENV}=${WORKFLOW_WORKER_ROLE}`],
])("disables schedules for %s pods of the Postgres world chart: %s", (role, reason) => {
  expect(schedulesDisabledReason({ [WORKFLOW_ROLE_ENV]: role })).toBe(reason);
});
