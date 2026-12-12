import { expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import { deriveToolSessionId } from "./id.js";

const caller: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "user-1",
  principalType: "user",
};

it("gives each served agent its own tool session for the same caller and key", () => {
  const own = deriveToolSessionId({ current: caller, key: "desk" });
  const alpha = deriveToolSessionId({ current: caller, key: "desk", servedAgent: "alpha" });
  const beta = deriveToolSessionId({ current: caller, key: "desk", servedAgent: "beta" });

  expect(new Set([own, alpha, beta]).size).toBe(3);
  expect(deriveToolSessionId({ current: caller, key: "desk", servedAgent: "alpha" })).toBe(alpha);
  expect(deriveToolSessionId({ current: caller, key: "desk", servedAgent: undefined })).toBe(own);
});
