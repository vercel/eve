import { describe, expect, it } from "vitest";

import { parseRelayedAuthorizationCallbacks } from "#context/codecs.js";
import { ContextContainer } from "#context/container.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { RelayedAuthorizationCallbacksKey } from "#execution/core/core-step.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";

describe("parseRelayedAuthorizationCallbacks", () => {
  it("preserves external, internal, and omitted source values across durable serialization", async () => {
    const callbacks: readonly AuthorizationCallbackInput[] = [
      {
        attemptId: "attempt-ext",
        callback: { method: "GET", params: { code: "ext-code", state: "ext-state" } },
        connectionName: "linear",
        source: "external",
      },
      {
        attemptId: "attempt-int",
        callback: { body: "payload", method: "POST", params: { code: "int-code" } },
        connectionName: "github",
        source: "internal",
      },
      {
        attemptId: "attempt-none",
        callback: { method: "GET", params: { code: "plain-code" } },
        connectionName: "notion",
      },
    ];

    const ctx = new ContextContainer();
    ctx.set(RelayedAuthorizationCallbacksKey, callbacks);

    const serialized = serializeCoreEntries(ctx);
    const restored = await deserializeValidatedCoreEntries(serialized);

    expect(restored.get(RelayedAuthorizationCallbacksKey)).toEqual(callbacks);
  });

  it.each(["invalid", "", null, 123, true, {}])(
    "rejects invalid source value %j",
    (invalidSource) => {
      expect(() =>
        parseRelayedAuthorizationCallbacks([
          {
            attemptId: "attempt-1",
            callback: { method: "GET", params: { code: "code-1" } },
            connectionName: "linear",
            source: invalidSource,
          },
        ]),
      ).toThrow('Invalid serialized context value for "eve.relayedAuthorizationCallbacks".');
    },
  );

  it("rejects invalid source even on a duplicate attemptId", () => {
    expect(() =>
      parseRelayedAuthorizationCallbacks([
        {
          attemptId: "attempt-dup",
          callback: { method: "GET", params: { code: "first" } },
          connectionName: "linear",
          source: "external",
        },
        {
          attemptId: "attempt-dup",
          callback: { method: "GET", params: { code: "second" } },
          connectionName: "linear",
          source: "invalid",
        },
      ]),
    ).toThrow('Invalid serialized context value for "eve.relayedAuthorizationCallbacks".');
  });
});
