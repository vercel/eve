import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import { isIP, type LookupFunction } from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestPublicUrl } from "#execution/web-fetch/request.js";

const networkMocks = vi.hoisted(() => ({
  agentClose: vi.fn(),
  agentInstances: [] as unknown[],
  agentOptions: [] as unknown[],
  dispatcherInstances: [] as unknown[],
  dispatcherTargets: [] as unknown[],
  fetch: vi.fn(),
  httpsRequest: vi.fn(),
  lookup: vi.fn(),
  socketAddresses: [] as unknown[],
}));

vi.mock("node:dns", () => ({
  lookup: networkMocks.lookup,
}));

vi.mock("node:https", () => ({
  request: networkMocks.httpsRequest,
}));

vi.mock("undici", () => ({
  Agent: class MockAgent {
    readonly options: unknown;

    constructor(options: unknown) {
      this.options = options;
      networkMocks.agentInstances.push(this);
      networkMocks.agentOptions.push(options);
    }

    close(): Promise<void> {
      return networkMocks.agentClose();
    }
  },
  Dispatcher1Wrapper: class MockDispatcher1Wrapper {
    readonly dispatcher: { readonly options: unknown; close(): Promise<void> };

    constructor(dispatcher: { readonly options: unknown; close(): Promise<void> }) {
      this.dispatcher = dispatcher;
      networkMocks.dispatcherInstances.push(this);
      networkMocks.dispatcherTargets.push(dispatcher);
    }

    close(): Promise<void> {
      return this.dispatcher.close();
    }
  },
}));

const REQUEST_OPTIONS = {
  headers: { Accept: "text/plain" },
  maxResponseSize: 100,
  signal: new AbortController().signal,
} as const;

interface MockResponse {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
}

beforeEach(() => {
  networkMocks.agentClose.mockReset();
  networkMocks.agentClose.mockResolvedValue(undefined);
  networkMocks.agentInstances.length = 0;
  networkMocks.agentOptions.length = 0;
  networkMocks.dispatcherInstances.length = 0;
  networkMocks.dispatcherTargets.length = 0;
  networkMocks.fetch.mockReset();
  networkMocks.httpsRequest.mockReset();
  vi.stubGlobal("fetch", networkMocks.fetch);
  networkMocks.lookup.mockReset();
  networkMocks.lookup.mockImplementation(
    (
      _hostname: string,
      _options: unknown,
      callback: (error: Error | null, addresses: LookupAddress[]) => void,
    ) => callback(null, [{ address: "93.184.216.34", family: 4 }]),
  );
  networkMocks.socketAddresses.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requestPublicUrl", () => {
  it("rejects HTTP and non-network URLs", async () => {
    for (const url of ["http://example.com", "file:///etc/passwd"]) {
      await expect(requestPublicUrl(url, REQUEST_OPTIONS), url).rejects.toThrow(
        "URL must start with https://",
      );
    }

    expect(networkMocks.lookup).not.toHaveBeenCalled();
    expect(networkMocks.fetch).not.toHaveBeenCalled();
  });

  it("rejects direct loopback, private, link-local, and address-translation targets", async () => {
    for (const url of [
      "https://127.0.0.1",
      "https://2130706433",
      "https://10.0.0.1",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]",
      "https://[fc00::1]",
      "https://[::ffff:7f00:1]",
      "https://[::ffff:c0a8:1]",
      "https://[64:ff9b::a9fe:a9fe]",
    ]) {
      await expect(requestPublicUrl(url, REQUEST_OPTIONS), url).rejects.toThrow(
        "URL must not target localhost, private, link-local, or reserved IP addresses",
      );
    }

    expect(networkMocks.lookup).not.toHaveBeenCalled();
    expect(networkMocks.fetch).not.toHaveBeenCalled();
  });

  it("rejects localhost names before DNS resolution", async () => {
    for (const url of [
      "https://localhost",
      "https://localhost.",
      "https://service.localhost",
      "https://service.localhost.",
    ]) {
      await expect(requestPublicUrl(url, REQUEST_OPTIONS), url).rejects.toThrow(
        "URL must not target localhost",
      );
    }

    expect(networkMocks.lookup).not.toHaveBeenCalled();
  });

  it("rejects a hostname when any resolved address is private", async () => {
    queueLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ]);
    queueResponse({});

    await expect(requestPublicUrl("https://example.com", REQUEST_OPTIONS)).rejects.toThrow(
      "URL must not target localhost, private, link-local, or reserved IP addresses",
    );

    expect(networkMocks.fetch).toHaveBeenCalledTimes(1);
    expect(networkMocks.agentClose).toHaveBeenCalledTimes(1);
  });

  it("resolves and validates addresses inside the socket lookup", async () => {
    queueLookup([
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      { address: "93.184.216.34", family: 4 },
    ]);
    queueResponse({
      body: "public content",
      headers: { "content-type": "text/plain" },
    });

    const response = await requestPublicUrl("https://example.com/page", REQUEST_OPTIONS);

    expect(await response.text()).toBe("public content");
    expect(networkMocks.fetch).toHaveBeenCalledTimes(1);
    expect(networkMocks.agentClose).toHaveBeenCalledTimes(1);

    const agentOptions = readAgentOptions(0);
    expect(agentOptions.connect.lookup).toBeTypeOf("function");
    expect(networkMocks.socketAddresses).toEqual([
      [
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ],
    ]);
    expect(networkMocks.lookup).toHaveBeenCalledWith(
      "example.com",
      {
        all: true,
        verbatim: true,
      },
      expect.any(Function),
    );

    const [, fetchOptions] = networkMocks.fetch.mock.calls[0]!;
    expect(fetchOptions).toMatchObject({
      dispatcher: expect.anything(),
      redirect: "manual",
    });
  });

  it("wraps the agent for Node fetch's legacy dispatcher API", async () => {
    queueResponse({ body: "public content" });

    await requestPublicUrl("https://example.com/page", REQUEST_OPTIONS);

    const [, fetchOptions] = networkMocks.fetch.mock.calls[0]!;
    const fetchDispatcher = (
      fetchOptions as RequestInit & {
        dispatcher: unknown;
      }
    ).dispatcher;

    expect(networkMocks.dispatcherTargets).toEqual(networkMocks.agentInstances);
    expect(fetchDispatcher).toBe(networkMocks.dispatcherInstances[0]);
  });

  it("rejects private redirect targets without requesting them", async () => {
    queueResponse({
      headers: { location: "https://169.254.169.254/latest/meta-data" },
      status: 302,
    });

    await expect(requestPublicUrl("https://example.com", REQUEST_OPTIONS)).rejects.toThrow(
      "URL must not target localhost, private, link-local, or reserved IP addresses",
    );

    expect(networkMocks.fetch).toHaveBeenCalledTimes(1);
    expect(networkMocks.agentClose).toHaveBeenCalledTimes(1);
    expect(networkMocks.lookup).toHaveBeenCalledTimes(1);
  });

  it("rejects redirects that downgrade to HTTP", async () => {
    queueResponse({
      headers: { location: "http://example.com/insecure" },
      status: 302,
    });

    await expect(requestPublicUrl("https://example.com", REQUEST_OPTIONS)).rejects.toThrow(
      "URL must start with https://",
    );

    expect(networkMocks.fetch).toHaveBeenCalledTimes(1);
    expect(networkMocks.agentClose).toHaveBeenCalledTimes(1);
    expect(networkMocks.lookup).toHaveBeenCalledTimes(1);
  });

  it("follows at most ten relative HTTPS redirects", async () => {
    for (let index = 1; index <= 11; index++) {
      queueResponse({
        headers: { location: `/redirect-${index}` },
        status: 301,
      });
    }

    const response = await requestPublicUrl("https://example.com/start", REQUEST_OPTIONS);

    expect(response.status).toBe(301);
    expect(networkMocks.fetch).toHaveBeenCalledTimes(11);
    expect(networkMocks.agentClose).toHaveBeenCalledTimes(11);
    expect(networkMocks.lookup).toHaveBeenCalledTimes(11);
    expect(networkMocks.fetch.mock.calls[10]![0]).toEqual(
      new URL("https://example.com/redirect-10"),
    );
  });

  it("rejects declared and streamed bodies over the response limit", async () => {
    queueResponse({
      headers: { "content-length": "101" },
    });

    await expect(requestPublicUrl("https://example.com/declared", REQUEST_OPTIONS)).rejects.toThrow(
      "Response too large",
    );

    queueResponse({
      body: "x".repeat(101),
    });

    await expect(requestPublicUrl("https://example.com/streamed", REQUEST_OPTIONS)).rejects.toThrow(
      "Response too large",
    );

    expect(networkMocks.agentClose).toHaveBeenCalledTimes(2);
  });

  describe("under Bun", () => {
    beforeEach(() => {
      vi.stubGlobal("Bun", {});
    });

    it("rejects a hostname resolving to a private address via node:https lookup without calling global fetch", async () => {
      queueLookup([
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ]);
      queueHttpsResponse({ body: "should not reach server" });

      await expect(
        requestPublicUrl("https://example.com/private", REQUEST_OPTIONS),
      ).rejects.toThrow(
        "URL must not target localhost, private, link-local, or reserved IP addresses",
      );

      expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
      expect(networkMocks.fetch).not.toHaveBeenCalled();
      expect(networkMocks.dispatcherInstances).toHaveLength(0);
    });

    it("resolves public hostnames through node:https lookup and re-checks each redirect hop", async () => {
      queueLookup([{ address: "93.184.216.34", family: 4 }]);
      queueHttpsResponse({
        headers: { location: "https://cdn.example.com/final" },
        status: 302,
      });
      queueLookup([{ address: "93.184.216.35", family: 4 }]);
      queueHttpsResponse({
        body: "bun public content",
        headers: { "content-type": "text/plain" },
      });

      const response = await requestPublicUrl("https://example.com/start", REQUEST_OPTIONS);

      expect(await response.text()).toBe("bun public content");
      expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(2);
      expect(networkMocks.fetch).not.toHaveBeenCalled();
      expect(networkMocks.dispatcherInstances).toHaveLength(0);
      expect(networkMocks.socketAddresses).toEqual([
        [{ address: "93.184.216.34", family: 4 }],
        [{ address: "93.184.216.35", family: 4 }],
      ]);
      expect(networkMocks.httpsRequest.mock.calls[0]![1]).toMatchObject({
        agent: false,
        lookup: expect.any(Function),
        method: "GET",
      });
    });

    it("rejects redirect targets that resolve to loopback or private addresses under Bun", async () => {
      queueLookup([{ address: "93.184.216.34", family: 4 }]);
      queueHttpsResponse({
        headers: { location: "https://internal.example.com/secret" },
        status: 302,
      });
      queueLookup([{ address: "::1", family: 6 }]);
      queueHttpsResponse({ body: "secret" });

      await expect(requestPublicUrl("https://example.com/start", REQUEST_OPTIONS)).rejects.toThrow(
        "URL must not target localhost, private, link-local, or reserved IP addresses",
      );

      expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(2);
      expect(networkMocks.fetch).not.toHaveBeenCalled();
    });
  });
});

function queueHttpsResponse(response: MockResponse): void {
  networkMocks.httpsRequest.mockImplementationOnce(
    (
      url: URL,
      options: { readonly lookup?: LookupFunction },
      onResponse: (
        res: PassThrough & {
          readonly complete: boolean;
          readonly headers: Record<string, string>;
          readonly rawHeaders: string[];
          readonly statusCode: number;
          readonly statusMessage: string;
        },
      ) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        destroy(error?: Error) {
          if (error !== undefined) {
            queueMicrotask(() => req.emit("error", error));
          }
          queueMicrotask(() => req.emit("close"));
          return req;
        },
        end() {
          const hostname = url.hostname.replace(/^\[(.*)\]$/u, "$1");
          const finish = () => {
            const rawHeaders: string[] = [];
            const normalizedHeaders: Record<string, string> = {};
            for (const [key, value] of Object.entries(response.headers ?? {})) {
              rawHeaders.push(key, value);
              normalizedHeaders[key.toLowerCase()] = value;
            }
            const stream = new PassThrough();
            const res = Object.assign(stream, {
              complete: true,
              headers: normalizedHeaders,
              rawHeaders,
              statusCode: response.status ?? 200,
              statusMessage: "OK",
            });
            onResponse(res);
            stream.end(response.body ?? "");
            queueMicrotask(() => req.emit("close"));
          };

          if (isIP(hostname) !== 0) {
            queueMicrotask(finish);
            return req;
          }

          void runLookup(options.lookup, hostname).then(
            (addresses) => {
              networkMocks.socketAddresses.push(addresses);
              finish();
            },
            (error: unknown) => {
              req.emit("error", error);
              req.emit("close");
            },
          );
          return req;
        },
      });
      return req;
    },
  );
}

function queueResponse(response: MockResponse): void {
  networkMocks.fetch.mockImplementationOnce(async (input: URL, options: RequestInit) => {
    await connectThroughDispatcher(input, options);
    return new Response(response.body ?? "", {
      headers: response.headers,
      status: response.status ?? 200,
    });
  });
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

function readAgentOptions(index: number): { connect: { lookup?: LookupFunction } } {
  return networkMocks.agentOptions[index] as { connect: { lookup?: LookupFunction } };
}

function runLookup(publicLookup: LookupFunction | undefined, hostname: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    expect(publicLookup).toBeTypeOf("function");

    publicLookup!(hostname, { all: true }, (error, addresses) => {
      if (error !== null) {
        reject(error);
        return;
      }

      resolve(addresses);
    });
  });
}

async function connectThroughDispatcher(input: URL, options: RequestInit): Promise<void> {
  const hostname = input.hostname.replace(/^\[(.*)\]$/u, "$1");
  if (isIP(hostname) !== 0) {
    return;
  }

  const dispatcher = (
    options as RequestInit & {
      dispatcher: { dispatcher: { options: unknown } };
    }
  ).dispatcher;
  const agentOptions = dispatcher.dispatcher.options as { connect: { lookup?: LookupFunction } };
  const addresses = await runLookup(agentOptions.connect.lookup, hostname);
  networkMocks.socketAddresses.push(addresses);
}
