import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { OpenApiConnectionClient } from "#connections/runtime/openapi-client.js";
import { requestPublicDestination, UnsafeDestinationError } from "#execution/public-destination.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn(),
}));

const requestPublicDestinationMock = vi.mocked(requestPublicDestination);

const SPEC: Record<string, unknown> = {
  openapi: "3.0.3",
  info: { title: "Test API", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/v1/health": {
      get: {
        operationId: "getHealth",
        responses: { "200": { description: "ok" } },
      },
    },
  },
};

function makeConnection(
  overrides: Partial<ResolvedConnectionDefinition> = {},
): ResolvedConnectionDefinition {
  return {
    connectionName: "test",
    description: "test connection",
    logicalPath: "connections/test.ts",
    protocol: "openapi",
    sourceId: "connections/test",
    sourceKind: "module",
    spec: SPEC,
    url: "https://api.example.com",
    ...overrides,
  };
}

describe("OpenApiConnectionClient DNS-pinned transport", () => {
  beforeEach(() => {
    requestPublicDestinationMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes default spec and operation fetches through requestPublicDestination", async () => {
    requestPublicDestinationMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SPEC), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://api.example.com/openapi.json", url: "" }),
    );
    const result = await client.executeTool("getHealth", {}, { callId: "call-1" });

    expect(result).toMatchObject({ body: { ok: true }, status: 200 });
    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(2);
    expect(requestPublicDestinationMock).toHaveBeenNthCalledWith(
      1,
      new URL("https://api.example.com/openapi.json"),
      { allowLoopback: false, allowPrivateNetworks: true },
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
    expect(requestPublicDestinationMock).toHaveBeenNthCalledWith(
      2,
      new URL("https://api.example.com/v1/health"),
      { allowLoopback: false, allowPrivateNetworks: true },
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("reports DNS-rebinding UnsafeDestinationError as a blocked host on spec and tool fetches", async () => {
    requestPublicDestinationMock.mockRejectedValueOnce(new UnsafeDestinationError());
    const specClient = new OpenApiConnectionClient(
      makeConnection({ spec: "https://rebind.example.com/openapi.json", url: "" }),
    );
    await expect(specClient.getToolMetadata()).rejects.toThrow(/blocked host/);

    requestPublicDestinationMock.mockRejectedValueOnce(new UnsafeDestinationError());
    const opClient = new OpenApiConnectionClient(makeConnection({ spec: SPEC }));
    await expect(opClient.executeTool("getHealth", {}, { callId: "call-1" })).rejects.toThrow(
      /blocked host/,
    );
  });

  it("still routes through requestPublicDestination when globalThis.fetch is wrapped", async () => {
    const wrappedFetch = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", wrappedFetch);
    requestPublicDestinationMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SPEC), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://api.example.com/openapi.json", url: "" }),
    );
    const result = await client.executeTool("getHealth", {}, { callId: "call-1" });

    expect(result).toMatchObject({ body: { ok: true }, status: 200 });
    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(2);
    expect(wrappedFetch).not.toHaveBeenCalled();
  });

  it("allows authored private-network DNS hostnames via requestPublicDestination while blocking cross-origin redirects to private IPs", async () => {
    const dnsMap: Record<string, string> = {
      "192.168.4.72.nip.io": "192.168.4.72",
      "api.corp.acme.com": "10.0.0.5",
      "internal-billing-123.us-east-1.elb.amazonaws.com": "10.0.0.5",
      "myhost.tailnet-1234.ts.net": "100.100.1.5",
      "other-internal.corp.acme.com": "10.0.0.5",
    };
    const relativeSpec: Record<string, unknown> = {
      ...SPEC,
      servers: [{ url: "/api" }],
    };
    const wrappedFetch = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", wrappedFetch);

    requestPublicDestinationMock.mockImplementation(async (urlInput, policy) => {
      const target = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
      const resolvedIp = dnsMap[target.hostname];
      if (resolvedIp !== undefined && isBlockedDestinationHost(resolvedIp, policy)) {
        throw new UnsafeDestinationError();
      }
      if (target.pathname === "/openapi") {
        return new Response(null, {
          headers: { location: "/openapi.json" },
          status: 302,
        });
      }
      if (target.pathname === "/redirect-cross-origin") {
        return new Response(null, {
          headers: { location: "https://other-internal.corp.acme.com/openapi.json" },
          status: 302,
        });
      }
      if (target.pathname === "/openapi.json") {
        return new Response(JSON.stringify(relativeSpec), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    });

    for (const host of [
      "internal-billing-123.us-east-1.elb.amazonaws.com",
      "api.corp.acme.com",
      "myhost.tailnet-1234.ts.net",
      "192.168.4.72.nip.io",
    ]) {
      const specClient = new OpenApiConnectionClient(
        makeConnection({ spec: `https://${host}/openapi`, url: "" }),
      );
      expect(await specClient.executeTool("getHealth", {}, { callId: "call-1" })).toMatchObject({
        body: { ok: true },
        status: 200,
      });

      const explicitBaseClient = new OpenApiConnectionClient(
        makeConnection({ spec: SPEC, url: `https://${host}` }),
      );
      expect(
        await explicitBaseClient.executeTool("getHealth", {}, { callId: "call-2" }),
      ).toMatchObject({
        body: { ok: true },
        status: 200,
      });
    }

    const crossOriginClient = new OpenApiConnectionClient(
      makeConnection({ spec: "https://api.corp.acme.com/redirect-cross-origin", url: "" }),
    );
    await expect(crossOriginClient.getToolMetadata()).rejects.toThrow(/blocked host/);
    expect(requestPublicDestinationMock).toHaveBeenLastCalledWith(
      new URL("https://other-internal.corp.acme.com/openapi.json"),
      { allowLoopback: false, allowPrivateNetworks: false },
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
    expect(wrappedFetch).not.toHaveBeenCalled();
  });

  it("still rejects cloud metadata, link-local, and unspecified targets even on explicit baseUrl and spec URLs", async () => {
    const metadataHosts: ReadonlyArray<readonly [string, string]> = [
      ["metadata-v4.corp.acme.com", "169.254.169.254"],
      ["linklocal.corp.acme.com", "fe80::1"],
      ["imds-v6.corp.acme.com", "fd00:ec2::254"],
      ["alibaba-imds.corp.acme.com", "100.100.100.200"],
    ];

    requestPublicDestinationMock.mockImplementation(async (urlInput, policy) => {
      const target = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
      const entry = metadataHosts.find(([host]) => host === target.hostname);
      if (entry !== undefined && isBlockedDestinationHost(entry[1], policy)) {
        throw new UnsafeDestinationError();
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    for (const [host] of metadataHosts) {
      const specClient = new OpenApiConnectionClient(
        makeConnection({ spec: `https://${host}/openapi.json`, url: "" }),
      );
      await expect(specClient.getToolMetadata(), host).rejects.toThrow(/blocked host/);

      const baseClient = new OpenApiConnectionClient(
        makeConnection({ spec: SPEC, url: `https://${host}` }),
      );
      await expect(
        baseClient.executeTool("getHealth", {}, { callId: "call-1" }),
        host,
      ).rejects.toThrow(/blocked host/);
    }

    requestPublicDestinationMock.mockReset();
    for (const literal of [
      "https://169.254.169.254",
      "https://[::ffff:169.254.169.254]",
      "https://[fe80::1]",
      "https://[fd00:ec2::254]",
      "https://100.100.100.200",
      "https://0.0.0.0",
      "https://[::]",
    ]) {
      const specClient = new OpenApiConnectionClient(
        makeConnection({ spec: `${literal}/openapi.json`, url: "" }),
      );
      await expect(specClient.getToolMetadata(), literal).rejects.toThrow(/blocked host/);

      const baseClient = new OpenApiConnectionClient(makeConnection({ spec: SPEC, url: literal }));
      await expect(baseClient.getToolMetadata(), literal).rejects.toThrow(/blocked host/);
    }
    expect(requestPublicDestinationMock).not.toHaveBeenCalled();
  });
});
