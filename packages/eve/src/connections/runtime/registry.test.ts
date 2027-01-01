import { describe, expect, it, vi } from "vitest";

import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { McpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";

function makeConnection(name: string): ResolvedConnectionDefinition {
  return {
    authorization: {
      getToken: async () => ({ token: `token-${name}` }),
      principalType: "app",
    },
    connectionName: name,
    description: `${name} connection`,
    logicalPath: `agent/connections/${name}.ts`,
    protocol: "mcp",
    sourceId: `connections/${name}`,
    sourceKind: "module",
    url: `https://${name}.example.com/mcp`,
  };
}

describe("ConnectionRegistryImpl", () => {
  it("returns connection names", () => {
    const registry = new ConnectionRegistryImpl([
      makeConnection("linear"),
      makeConnection("github"),
    ]);

    expect(registry.getConnectionNames()).toEqual(["linear", "github"]);
  });

  it("returns all resolved definitions", () => {
    const connections = [makeConnection("linear"), makeConnection("github")];
    const registry = new ConnectionRegistryImpl(connections);

    expect(registry.getConnections()).toBe(connections);
  });

  it("returns an empty list when there are no connections", () => {
    const registry = new ConnectionRegistryImpl([]);

    expect(registry.getConnectionNames()).toEqual([]);
    expect(registry.getConnections()).toEqual([]);
  });

  it("creates a client lazily on getClient", () => {
    const registry = new ConnectionRegistryImpl([makeConnection("linear")]);

    const client = registry.getClient("linear");
    expect(client).toBeDefined();
  });

  it("returns the same client instance on repeated getClient calls", () => {
    const registry = new ConnectionRegistryImpl([makeConnection("linear")]);

    const first = registry.getClient("linear");
    const second = registry.getClient("linear");
    expect(first).toBe(second);
  });

  it("returns different clients for different connections", () => {
    const registry = new ConnectionRegistryImpl([
      makeConnection("linear"),
      makeConnection("github"),
    ]);

    const linearClient = registry.getClient("linear");
    const githubClient = registry.getClient("github");
    expect(linearClient).not.toBe(githubClient);
  });

  it("throws for an unregistered connection name", () => {
    const registry = new ConnectionRegistryImpl([makeConnection("linear")]);

    expect(() => registry.getClient("nonexistent")).toThrow(
      'Connection "nonexistent" is not registered.',
    );
  });

  it("dispose clears the client cache", async () => {
    const registry = new ConnectionRegistryImpl([makeConnection("linear")]);

    const before = registry.getClient("linear");
    await registry.dispose();
    const after = registry.getClient("linear");

    expect(before).not.toBe(after);
  });

  it("borrows MCP clients from a shared pool and returns them on dispose", async () => {
    const pool = new McpClientPool();
    const connections = [makeConnection("linear")];
    const first = new ConnectionRegistryImpl(connections, { pool, scope: "turn-1" });
    const client = first.getClient("linear");
    const close = vi.spyOn(client, "close");

    await first.dispose();
    const second = new ConnectionRegistryImpl(connections, { pool, scope: "turn-1" });

    expect(second.getClient("linear")).toBe(client);
    expect(close).not.toHaveBeenCalled();
  });

  it("closes a borrowed client when a dynamic definition replaces it", async () => {
    const pool = new McpClientPool();
    const registry = new ConnectionRegistryImpl([makeConnection("linear")], {
      pool,
      scope: "turn-1",
    });
    const client = registry.getClient("linear");
    const close = vi.spyOn(client, "close");

    await registry.replaceDynamicConnections(new Map([["resolver", [makeConnection("linear")]]]));

    expect(close).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);
  });

  it("pools dynamic MCP connections by semantic key across registries and refreshes live definitions in place", async () => {
    const pool = new McpClientPool();
    const first = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    await first.replaceDynamicConnections(
      new Map([["resolver", [makeConnection("linear")]]]),
      new Map([["linear", "v1"]]),
    );
    const client = first.getClient("linear");
    const close = vi.spyOn(client, "close");

    await first.replaceDynamicConnections(
      new Map([["resolver", [makeConnection("linear")]]]),
      new Map([["linear", "v1"]]),
    );
    expect(first.getClient("linear")).toBe(client);
    expect(close).not.toHaveBeenCalled();

    await first.dispose();
    expect(close).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);

    const second = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    const hoisted = makeConnection("linear");
    await second.replaceDynamicConnections(
      new Map([["resolver", [hoisted]]]),
      new Map([["linear", "v1"]]),
    );
    expect(second.getClient("linear")).toBe(client);

    await second.replaceDynamicConnections(
      new Map([["resolver", [hoisted]]]),
      new Map([["linear", "v2"]]),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(second.getClient("linear")).not.toBe(client);
    await second.dispose();
  });

  it("isolates dynamic MCP pool keys by static headers even when mixed with callback headers, and avoids mutating active concurrent leases", async () => {
    const pool = new McpClientPool();
    const tenantA = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    await tenantA.replaceDynamicConnections(
      new Map([
        [
          "resolver",
          [
            {
              ...makeConnection("linear"),
              headers: { "x-tenant": "acme", "x-trace": () => "t1" },
            },
          ],
        ],
      ]),
    );
    const clientA = tenantA.getClient("linear");
    await tenantA.dispose();

    const tenantB = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    await tenantB.replaceDynamicConnections(
      new Map([
        [
          "resolver",
          [
            {
              ...makeConnection("linear"),
              headers: { "x-tenant": "globex", "x-trace": () => "t2" },
            },
          ],
        ],
      ]),
    );
    const clientB = tenantB.getClient("linear");
    expect(clientB).not.toBe(clientA);

    const concurrent = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    const concurrentDef = {
      ...makeConnection("linear"),
      headers: { "x-tenant": "globex", "x-trace": () => "t3" },
    };
    await concurrent.replaceDynamicConnections(new Map([["resolver", [concurrentDef]]]));
    const clientConcurrent = concurrent.getClient("linear");
    expect(clientConcurrent).not.toBe(clientB);

    const closeB = vi.spyOn(clientB, "close");
    await tenantB.dispose();
    expect(closeB).toHaveBeenCalledOnce();
    await concurrent.dispose();
  });

  it("retires a pooled client when a dynamic connection turns skills off", async () => {
    const pool = new McpClientPool();
    const registry = new ConnectionRegistryImpl([], { pool, scope: "turn" });
    const connection = makeConnection("manuals");
    await registry.replaceDynamicConnections(
      new Map([["provider", [{ ...connection, skills: true }]]]),
    );
    const first = registry.getClient("manuals");
    await registry.replaceDynamicConnections(new Map([["provider", [connection]]]));
    expect(registry.getClient("manuals")).not.toBe(first);
    await registry.dispose();
  });

  it("keeps dynamic connections with experimental_events out of the shared pool", async () => {
    const pool = new McpClientPool();
    const registry = new ConnectionRegistryImpl([], { pool, scope: "turn-1" });
    await registry.replaceDynamicConnections(
      new Map([
        [
          "resolver",
          [
            {
              ...makeConnection("linear"),
              experimental_events: {
                authorization: { getToken: async () => ({ token: "t" }), principalType: "app" },
                backend: {} as never,
                callbacks: {} as never,
                connector: "linear",
              },
            },
          ],
        ],
      ]),
    );
    const close = vi.spyOn(registry.getClient("linear"), "close");

    await registry.dispose();

    expect(close).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);
  });

  it("does not borrow from the pool after dispose", async () => {
    const pool = new McpClientPool();
    const registry = new ConnectionRegistryImpl([makeConnection("linear")], {
      pool,
      scope: "turn-1",
    });
    await registry.dispose();

    registry.getClient("linear");

    expect(pool.size).toBe(0);
  });
});
