import { describe, expect, it } from "vitest";

import {
  createEveWorldQueueTrigger,
  deriveEveWorldQueueNamespace,
  deriveEveWorldQueueTopic,
  EVE_HOST_ENV,
  resolveEveHostMode,
} from "#shared/host-mode.js";
import { deriveEveWorkflowQueueNamespace } from "#hosts/workflow/runtime/queue-namespace.js";

describe("host-mode", () => {
  it("defaults to workflow when neither option nor env is set", () => {
    expect(resolveEveHostMode(undefined, {})).toBe("workflow");
    expect(resolveEveHostMode("", {})).toBe("workflow");
    expect(resolveEveHostMode(undefined, { [EVE_HOST_ENV]: "" })).toBe("workflow");
  });

  it("reads EVE_HOST from env and lets explicit option override env", () => {
    expect(resolveEveHostMode(undefined, { [EVE_HOST_ENV]: "world" })).toBe("world");
    expect(resolveEveHostMode("world", { [EVE_HOST_ENV]: "workflow" })).toBe("world");
    expect(resolveEveHostMode("workflow", { [EVE_HOST_ENV]: "world" })).toBe("workflow");
  });

  it("rejects unknown host values", () => {
    expect(() => resolveEveHostMode("invalid", {})).toThrow(/Unsupported eve host/);
    expect(() => resolveEveHostMode(undefined, { [EVE_HOST_ENV]: "bogus" })).toThrow(
      /Unsupported eve host/,
    );
  });

  it("derives an isolated queue namespace and Vercel trigger distinct from workflow host", () => {
    const worldNs = deriveEveWorldQueueNamespace("my-agent");
    const workflowNs = deriveEveWorkflowQueueNamespace("my-agent");
    expect(worldNs).toMatch(/^eveactor[0-9a-f]+$/);
    expect(worldNs).not.toBe(workflowNs);
    expect(deriveEveWorldQueueTopic("my-agent")).toBe(`__${worldNs}_wkf_workflow_*`);
    expect(createEveWorldQueueTrigger("my-agent")).toEqual({
      consumer: "default",
      initialDelaySeconds: 0,
      retryAfterSeconds: 5,
      topic: `__${worldNs}_wkf_workflow_*`,
      type: "queue/v2beta",
    });
  });
});
