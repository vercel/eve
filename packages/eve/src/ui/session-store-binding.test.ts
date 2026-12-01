import { describe, expect, it } from "vitest";

import { createSessionStoreBinding } from "./session-store-binding.js";

describe("createSessionStoreBinding", () => {
  it("returns the identical resuming snapshot until the store changes", () => {
    const binding = createSessionStoreBinding({
      baseUrl: "https://eve.test",
      initialSession: { sessionId: "session_1", streamIndex: 0 },
      resume: true,
    });

    expect(binding.snapshot().status).toBe("resuming");
    expect(binding.snapshot()).toBe(binding.snapshot());
  });
});
