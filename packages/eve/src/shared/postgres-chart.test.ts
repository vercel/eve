import { describe, expect, it } from "vitest";

import {
  extendByWorkflowShutdownGrace,
  resolveWorkflowRole,
  WORKFLOW_PRUNE_COMMAND,
  WORKFLOW_ROLE_ENV,
  WORKFLOW_SERVICE_ROLE,
  WORKFLOW_SHUTDOWN_GRACE_ENV,
  WORKFLOW_WORKER_ROLE,
} from "./postgres-chart.js";

describe("resolveWorkflowRole", () => {
  it.each([
    [undefined, undefined],
    ["", undefined],
    [WORKFLOW_SERVICE_ROLE, WORKFLOW_SERVICE_ROLE],
    [` ${WORKFLOW_WORKER_ROLE} `, WORKFLOW_WORKER_ROLE],
  ])("reads %j as %j", (value, role) => {
    expect(resolveWorkflowRole({ [WORKFLOW_ROLE_ENV]: value })).toBe(role);
  });

  it("refuses the prune role with the chart command that runs the bundled pruner", () => {
    expect(() => resolveWorkflowRole({ [WORKFLOW_ROLE_ENV]: "prune" })).toThrow(
      `versionPinning.prune.command to [${WORKFLOW_PRUNE_COMMAND.join(", ")}]`,
    );
  });

  it("refuses an unknown role", () => {
    expect(() => resolveWorkflowRole({ [WORKFLOW_ROLE_ENV]: "web" })).toThrow('got "web"');
  });
});

describe("extendByWorkflowShutdownGrace", () => {
  it.each([
    [undefined, 1_000],
    ["", 1_000],
    ["abc", 1_000],
    ["-5", 1_000],
    ["1.5", 1_000],
    ["385000", 386_000],
    [String(Number.MAX_SAFE_INTEGER), 2 ** 31 - 1],
  ])("extends a 1s wait by %j to %d", (value, expected) => {
    expect(extendByWorkflowShutdownGrace(1_000, { [WORKFLOW_SHUTDOWN_GRACE_ENV]: value })).toBe(
      expected,
    );
  });
});
