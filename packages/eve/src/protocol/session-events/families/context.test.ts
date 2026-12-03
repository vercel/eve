import { describe, expect, it } from "vitest";

import { schemaViolation } from "#protocol/session-events/schemas.js";

const started = (data: Record<string, unknown>) => ({
  data: { changeId: "c_0", kind: "compaction", ...data },
  type: "context.started",
});

describe("context.started", () => {
  it("validates with and without the compaction strategy's name", () => {
    expect(schemaViolation(started({}), "fact")).toBeUndefined();
    expect(schemaViolation(started({ strategy: "text:bottom" }), "fact")).toBeUndefined();
  });

  it("rejects an empty or non-string strategy", () => {
    expect(schemaViolation(started({ strategy: "" }), "fact")).toContain("strategy");
    expect(schemaViolation(started({ strategy: 1 }), "fact")).toContain("strategy");
  });
});
