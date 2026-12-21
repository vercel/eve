import { describe, expect, it } from "vitest";

import { coreHost, withCoreHost } from "#context/core-host.js";
import { createEveCoreHost } from "#runtime/register-eve-host.js";

describe("createEveCoreHost", () => {
  it("returns a complete eve CoreHost without reading or mutating scoped or global coreHost", () => {
    const globalBefore = coreHost();
    const created = withCoreHost(
      {
        telemetry: {
          packageUserAgent: () => "scoped-override/0.0.1",
          recordErrorOnActiveSpan: () => {},
        },
      },
      () => createEveCoreHost(),
    );

    expect(created).not.toBe(globalBefore);
    expect(created.auth?.authorization).toBeDefined();
    expect(created.auth?.modelCredentials).toBeDefined();
    expect(created.host?.attachments).toBeDefined();
    expect(created.host?.sandbox).toBeDefined();
    expect(created.host?.inspectTaskPromotion).toBeTypeOf("function");
    expect(created.provider?.gateway).toBeDefined();
    expect(created.provider?.modelErrors).toBeDefined();
    expect(created.provider?.nativeCompaction).toBeDefined();
    expect(created.provider?.webSearchProvider).toBeDefined();
    expect(created.telemetry?.packageUserAgent?.()).not.toBe("scoped-override/0.0.1");
    expect(coreHost()).toBe(globalBefore);
  });
});
