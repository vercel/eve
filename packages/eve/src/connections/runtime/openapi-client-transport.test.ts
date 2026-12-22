import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { IncomingMessage, RequestOptions } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { OpenApiConnectionClient } from "#connections/runtime/openapi-client.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";

const networkMocks = vi.hoisted(() => ({
  httpRequest: vi.fn(),
  httpsRequest: vi.fn(),
  lookup: vi.fn(),
  requestOptions: [] as RequestOptions[],
  requestUrls: [] as URL[],
  socketAddresses: [] as unknown[],
}));

vi.mock("node:dns", () => ({
  lookup: networkMocks.lookup,
}));

vi.mock("node:http", () => ({
  default: { request: networkMocks.httpRequest },
  request: networkMocks.httpRequest,
}));

vi.mock("node:https", () => ({
  default: { request: networkMocks.httpsRequest },
  request: networkMocks.httpsRequest,
}));

const VALID_SPEC = {
  openapi: "3.0.3",
  info: { title: "Demo", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/items": {
      get: { operationId: "listItems", responses: { "200": { description: "ok" } } },
    },
  },
};

const EXECUTE_OPTIONS = { callId: "call-1" } as const;

interface MockResponse {
  readonly body?: string;
  readonly bodyStream?: Readable;
  readonly error?: Error;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
}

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
    spec: "https://specs.example.com/openapi.json",
    url: "",
    ...overrides,
  };
}

beforeEach(() => {
  networkMocks.httpRequest.mockReset();
  networkMocks.httpsRequest.mockReset();
  networkMocks.requestOptions.length = 0;
  networkMocks.requestUrls.length = 0;
  networkMocks.socketAddresses.length = 0;
  networkMocks.lookup.mockReset();
  networkMocks.lookup.mockImplementation(
    (
      _hostname: string,
      _options: unknown,
      callback: (error: Error | null, addresses: LookupAddress[]) => void,
    ) => callback(null, [{ address: "93.184.216.34", family: 4 }]),
  );
});

describe("OpenApiConnectionClient resolved-address validation", () => {
  it.each([
    ["IPv4 loopback", [{ address: "127.0.0.1", family: 4 }] as LookupAddress[]],
    ["IPv6 loopback", [{ address: "::1", family: 6 }] as LookupAddress[]],
    ["RFC 1918 private IPv4", [{ address: "10.0.0.5", family: 4 }] as LookupAddress[]],
    ["link-local metadata IPv4", [{ address: "169.254.169.254", family: 4 }] as LookupAddress[]],
    ["IPv6 ULA", [{ address: "fc00::1", family: 6 }] as LookupAddress[]],
    ["IPv4-mapped IPv6 metadata", [{ address: "::ffff:a9fe:a9fe", family: 6 }] as LookupAddress[]],
    [
      "dual-homed public and private records",
      [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.8", family: 4 },
      ] as LookupAddress[],
    ],
  ])("blocks cross-origin spec redirect resolving to %s", async (_label, targetAddresses) => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup(targetAddresses);
    queueHttpsResponse({
      headers: { location: "https://private.example.test/internal" },
      status: 302,
    });
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);

    expect(networkMocks.socketAddresses).toEqual([[{ address: "93.184.216.34", family: 4 }]]);
  });

  it("validates and pins each hop across a multi-hop public-to-private redirect chain", async () => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueLookup([{ address: "10.0.0.9", family: 4 }]);
    queueHttpsResponse({
      headers: { location: "https://cdn.example.com/step-1" },
      status: 302,
    });
    queueHttpsResponse({
      headers: { location: "https://internal.example.test/step-2" },
      status: 302,
    });
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);

    expect(networkMocks.requestUrls.map((url) => url.href)).toEqual([
      "https://specs.example.com/openapi.json",
      "https://cdn.example.com/step-1",
      "https://internal.example.test/step-2",
    ]);
    expect(networkMocks.socketAddresses).toEqual([
      [{ address: "93.184.216.34", family: 4 }],
      [{ address: "93.184.216.35", family: 4 }],
    ]);
    expect(networkMocks.requestOptions[1]?.agent).toBe(false);
  });

  it("blocks same-origin spec redirect when a public spec host rebinds to a private IP", async () => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "127.0.0.1", family: 4 }]);
    queueHttpsResponse({
      headers: { location: "/v2/openapi.json" },
      status: 302,
    });
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);

    expect(networkMocks.socketAddresses).toEqual([[{ address: "93.184.216.34", family: 4 }]]);
  });

  it("pins resolved addresses per redirect chain and re-resolves between independent operations for a configured private DNS spec host", async () => {
    const relativeSpec = {
      ...VALID_SPEC,
      servers: [{ url: "/api" }],
    };
    queueLookup([{ address: "10.1.2.3", family: 4 }]);
    queueLookup([{ address: "10.1.2.4", family: 4 }]);
    queueLookup([{ address: "10.1.2.5", family: 4 }]);
    queueLookup([{ address: "169.254.169.254", family: 4 }]);
    queueHttpsResponse({
      headers: { location: "/openapi.json" },
      status: 301,
    });
    queueHttpsResponse({
      body: JSON.stringify(relativeSpec),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      headers: { location: "/api/v2/items" },
      status: 308,
    });
    queueHttpsResponse({
      body: JSON.stringify({ items: ["first"] }),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      headers: { location: "/api/v2/items" },
      status: 308,
    });
    queueHttpsResponse({
      body: JSON.stringify({ items: ["second"] }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://internal.corp.example/openapi", url: "" }),
    );
    const first = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);
    const second = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(first).toEqual({ status: 200, statusText: "", body: { items: ["first"] } });
    expect(second).toEqual({ status: 200, statusText: "", body: { items: ["second"] } });
    expect(networkMocks.lookup).toHaveBeenCalledTimes(3);
    expect(networkMocks.socketAddresses).toEqual([
      [{ address: "10.1.2.3", family: 4 }],
      [{ address: "10.1.2.3", family: 4 }],
      [{ address: "10.1.2.4", family: 4 }],
      [{ address: "10.1.2.4", family: 4 }],
      [{ address: "10.1.2.5", family: 4 }],
      [{ address: "10.1.2.5", family: 4 }],
    ]);
  });

  it("recovers through DNS when a configured private DNS service rotates addresses after a connection error", async () => {
    const relativeSpec = {
      ...VALID_SPEC,
      servers: [{ url: "/api" }],
    };
    queueLookup([{ address: "10.1.2.3", family: 4 }]);
    queueLookup([{ address: "10.1.2.3", family: 4 }]);
    queueLookup([{ address: "10.1.2.4", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(relativeSpec),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      error: Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:443"), {
        code: "ECONNREFUSED",
      }),
    });
    queueHttpsResponse({
      body: JSON.stringify({ recovered: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://internal.corp.example/openapi", url: "" }),
    );
    await expect(client.executeTool("listItems", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /ECONNREFUSED/,
    );
    const retried = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(retried).toEqual({ status: 200, statusText: "", body: { recovered: true } });
    expect(networkMocks.socketAddresses).toEqual([
      [{ address: "10.1.2.3", family: 4 }],
      [{ address: "10.1.2.3", family: 4 }],
      [{ address: "10.1.2.4", family: 4 }],
    ]);
  });

  it("does not treat a dual-homed public and private spec host as a private spec origin", async () => {
    const relativeSpec = {
      ...VALID_SPEC,
      servers: [{ url: "/api" }],
    };
    queueLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    queueLookup([{ address: "10.0.0.1", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(relativeSpec),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: JSON.stringify({ secret: "nope" }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.executeTool("listItems", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /blocked host/,
    );
    expect(networkMocks.socketAddresses).toEqual([
      [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    ]);
  });

  it("allows inline specs targeting private DNS servers without baseUrl and pins same-origin operation redirects", async () => {
    const inlinePrivateSpec = {
      ...VALID_SPEC,
      servers: [{ url: "https://api.internal.example.com" }],
    };
    queueLookup([{ address: "10.0.0.5", family: 4 }]);
    queueLookup([{ address: "169.254.169.254", family: 4 }]);
    queueHttpsResponse({
      headers: { location: "/v2/items" },
      status: 308,
    });
    queueHttpsResponse({
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: inlinePrivateSpec, url: "" }),
    );
    const result = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(result).toEqual({ status: 200, statusText: "", body: { ok: true } });
    expect(networkMocks.lookup).toHaveBeenCalledTimes(1);
    expect(networkMocks.socketAddresses).toEqual([
      [{ address: "10.0.0.5", family: 4 }],
      [{ address: "10.0.0.5", family: 4 }],
    ]);
  });

  it("skips buffering same-origin operation redirect bodies while preserving unfollowed redirect bodies", async () => {
    const slowIntermediateBody = new Readable({ read() {} });
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      bodyStream: slowIntermediateBody,
      headers: {
        "content-length": String(5 * 1024 * 1024 + 1),
        location: "/v2/items",
      },
      status: 302,
    });
    queueHttpsResponse({
      body: JSON.stringify({ followed: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: "invalid location body",
      headers: {
        "content-type": "text/plain",
        location: "http://[::1",
      },
      status: 302,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    const followed = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);
    expect(followed).toEqual({ status: 200, statusText: "", body: { followed: true } });
    expect(slowIntermediateBody.destroyed).toBe(true);

    const invalidLocation = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);
    expect(invalidLocation).toEqual({
      status: 302,
      statusText: "",
      body: "invalid location body",
    });
  });

  it("preserves cross-origin 3xx response bodies on spec-derived base URLs", async () => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: "moved",
      headers: {
        "content-type": "text/plain",
        location: "https://storage.example.net/archive.tar.gz",
      },
      status: 302,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    const result = await client.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(result).toEqual({
      status: 302,
      statusText: "",
      body: "moved",
      location: "https://storage.example.net/archive.tar.gz",
    });
  });

  it("sends default Accept and User-Agent headers on spec-derived operations without overriding caller headers", async () => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const defaultClient = new OpenApiConnectionClient(makeConnection());
    await defaultClient.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(networkMocks.requestOptions[1]?.headers).toMatchObject({
      accept: "*/*",
      "accept-encoding": "gzip, deflate, br",
      "user-agent": "node",
    });

    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.35", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const customClient = new OpenApiConnectionClient(
      makeConnection({
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "custom-agent/1.0",
        },
      }),
    );
    await customClient.executeTool("listItems", {}, EXECUTE_OPTIONS);

    expect(networkMocks.requestOptions[3]?.headers).toMatchObject({
      Accept: "application/vnd.github+json",
      "User-Agent": "custom-agent/1.0",
    });
    expect(networkMocks.requestOptions[3]?.headers).not.toHaveProperty("accept");
    expect(networkMocks.requestOptions[3]?.headers).not.toHaveProperty("user-agent");
  });

  it("blocks a cross-origin redirect from bouncing back to an explicitly private initial spec origin", async () => {
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueHttpsResponse({
      headers: { location: "https://public.example.com/bounce" },
      status: 302,
    });
    queueHttpsResponse({
      headers: { location: "https://10.1.2.3/admin" },
      status: 302,
    });

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://10.1.2.3/openapi", url: "" }),
    );
    await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);

    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(2);
  });

  it("allows loopback redirects for local loopback specs while blocking reserved private IPs", async () => {
    queueLookup([{ address: "127.0.0.1", family: 4 }]);
    queueHttpResponse({
      headers: { location: "http://127.0.0.1:3001/openapi.json" },
      status: 302,
    });
    queueHttpResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const loopbackClient = new OpenApiConnectionClient(
      makeConnection({ spec: "http://localhost:3000/openapi.json", url: "" }),
    );
    await expect(loopbackClient.getToolMetadata()).resolves.toHaveLength(1);

    queueLookup([{ address: "127.0.0.1", family: 4 }]);
    queueLookup([{ address: "10.0.0.5", family: 4 }]);
    queueHttpResponse({
      headers: { location: "https://private.example.test/openapi.json" },
      status: 302,
    });
    queueHttpsResponse({
      body: JSON.stringify(VALID_SPEC),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const blockedClient = new OpenApiConnectionClient(
      makeConnection({ spec: "http://localhost:3000/openapi.json", url: "" }),
    );
    await expect(blockedClient.getToolMetadata()).rejects.toThrow(/blocked host/);
  });

  it("blocks spec-derived server hostnames that resolve to private addresses during tool execution", async () => {
    const specWithPrivateServer = {
      ...VALID_SPEC,
      servers: [{ url: "https://private.example.test" }],
    };
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "127.0.0.1", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(specWithPrivateServer),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      body: JSON.stringify({ secret: "nope" }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(
      makeConnection({
        authorization: { getToken: async () => ({ token: "secret-token" }), principalType: "app" },
      }),
    );

    await expect(client.executeTool("listItems", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /blocked host/,
    );
    expect(networkMocks.socketAddresses).toEqual([[{ address: "93.184.216.34", family: 4 }]]);
  });

  it("blocks DNS rebinding on same-origin operation redirects for spec-derived public servers", async () => {
    const relativeSpec = {
      ...VALID_SPEC,
      servers: [{ url: "/api" }],
    };
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "93.184.216.34", family: 4 }]);
    queueLookup([{ address: "10.0.0.12", family: 4 }]);
    queueHttpsResponse({
      body: JSON.stringify(relativeSpec),
      headers: { "content-type": "application/json" },
      status: 200,
    });
    queueHttpsResponse({
      headers: { location: "/api/v2/items" },
      status: 308,
    });
    queueHttpsResponse({
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      status: 200,
    });

    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.executeTool("listItems", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /blocked host/,
    );
    expect(networkMocks.socketAddresses).toEqual([
      [{ address: "93.184.216.34", family: 4 }],
      [{ address: "93.184.216.34", family: 4 }],
    ]);
  });
});

function queueHttpResponse(response: MockResponse): void {
  queueResponse(networkMocks.httpRequest, response);
}

function queueHttpsResponse(response: MockResponse): void {
  queueResponse(networkMocks.httpsRequest, response);
}

function queueResponse(target: ReturnType<typeof vi.fn>, response: MockResponse): void {
  target.mockImplementationOnce(
    (url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void) => {
      networkMocks.requestUrls.push(url);
      networkMocks.requestOptions.push(options);

      const req = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          this.destroyed = true;
          return this;
        },
        end() {
          void connectThroughLookup(url, options.lookup as LookupFunction | undefined).then(
            () => {
              if (response.error !== undefined) {
                req.emit("error", response.error);
                return;
              }
              const rawHeaders: string[] = [];
              for (const [key, value] of Object.entries(response.headers ?? {})) {
                rawHeaders.push(key, value);
              }
              const body = response.body ?? "";
              const stream =
                response.bodyStream ?? Readable.from(body.length > 0 ? [Buffer.from(body)] : []);
              const res = Object.assign(stream, {
                complete: true,
                rawHeaders,
                statusCode: response.status ?? 200,
                statusMessage: "",
              });
              onResponse(res as IncomingMessage);
            },
            (error: Error) => {
              req.emit("error", error);
            },
          );
          return this;
        },
      });
      return req;
    },
  );
}

function queueLookup(addresses: LookupAddress[]): void {
  networkMocks.lookup.mockImplementationOnce(
    (
      _hostname: string,
      _options: unknown,
      callback: (error: Error | null, addresses: LookupAddress[]) => void,
    ) => callback(null, addresses),
  );
}

function runLookup(lookupFunction: LookupFunction | undefined, hostname: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    expect(lookupFunction).toBeTypeOf("function");

    lookupFunction!(hostname, { all: true }, (error, addresses) => {
      if (error !== null) {
        reject(error);
        return;
      }

      resolve(addresses);
    });
  });
}

async function connectThroughLookup(
  input: URL,
  lookupFunction: LookupFunction | undefined,
): Promise<void> {
  const hostname = input.hostname.replace(/^\[(.*)\]$/u, "$1");
  if (isIP(hostname) !== 0) {
    return;
  }

  const addresses = await runLookup(lookupFunction, hostname);
  networkMocks.socketAddresses.push(addresses);
}
