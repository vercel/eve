import { describe, expect, it } from "vitest";
import { compileConnectionValue } from "#compiler/normalize-connection.js";
import { defineWebhookConnection } from "#public/definitions/connections/webhook.js";
import { readStampedConnectionProtocol } from "#public/definitions/connections/protocol.js";
import { resolveDynamicConnectionValue } from "#runtime/resolve-connection.js";
import { ConnectionRegistryImpl } from "#runtime/connections/registry.js";
import { hydrateResolvedConnection } from "#runtime/resolve-connection.js";

describe("defineWebhookConnection", () => {
  it("stamps webhook protocol, compiles static_events, and excludes itself from the tool registry", () => {
    const webhook = defineWebhookConnection({
      description: "Stripe billing webhooks",
      events: {
        methods: ["POST", "GET"],
        verify: () => ({ ok: false }),
        onEvent: () => {},
      },
    });
    expect(readStampedConnectionProtocol(webhook)).toBe("webhook");

    const compiled = compileConnectionValue(
      {
        connectionName: "stripe",
        sourceId: "stripe",
        sourceKind: "module",
        logicalPath: "connections/stripe.ts",
      },
      webhook,
    );
    expect(compiled.kind).toBe("connection");
    if (compiled.kind !== "connection") return;
    expect(compiled.definition.protocol).toBe("webhook");
    expect(compiled.definition.static_events).toEqual({ methods: ["POST", "GET"] });
    expect(compiled.definition.url).toBe("");

    const resolved = hydrateResolvedConnection(compiled.definition, { ...webhook });
    expect(resolved.protocol).toBe("webhook");
    expect(resolved.static_events?.methods).toEqual(["POST", "GET"]);

    const registry = new ConnectionRegistryImpl([resolved]);
    expect(registry.getConnections()).toEqual([]);
    expect(registry.getConnectionNames()).toEqual([]);
  });

  it("rejects dynamic webhook connections", () => {
    const webhook = defineWebhookConnection({
      events: {
        verify: () => ({ ok: false }),
        onEvent: () => {},
      },
    });
    expect(() =>
      resolveDynamicConnectionValue(webhook, {
        connectionName: "stripe",
        sourceId: "stripe",
        sourceKind: "module",
        logicalPath: "connections/stripe.ts",
      }),
    ).toThrow("statically authored");
  });
});
