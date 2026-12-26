import { describe, expect, it } from "vitest";

import { turnInputOnly } from "#harness/hitl/input-queue.js";
import { frameworkMessageKindForStepInput, markFrameworkStepInput } from "#harness/messages.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "human",
};

describe("turnInputOnly", () => {
  it("preserves auth and uploadPolicy on framework-kind messages copied by preserveFrameworkKind", () => {
    const input = {
      ...markFrameworkStepInput(
        { message: '<task_result id="t1">done</task_result>' },
        "task.result",
      ),
      auth: alice,
      uploadPolicy: { allowedMediaTypes: ["text/plain"], maxBytes: 1024, maxFiles: 1 },
    };

    const result = turnInputOnly(input);
    expect(result).toBeDefined();
    expect(result?.auth).toEqual(alice);
    expect(result?.uploadPolicy).toEqual(input.uploadPolicy);
    expect(frameworkMessageKindForStepInput(result)).toBe("task.result");
  });
});
