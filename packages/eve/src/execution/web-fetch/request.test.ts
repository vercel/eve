import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { IncomingMessage, RequestOptions } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { requestPublicUrl } from "#execution/web-fetch/request.js";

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
  networkMocks.httpRequest.mockReset();
  networkMocks.httpsRequest.mockReset();
  networkMocks.requestOptions.length = 0;
  networkMocks.requestUrls.length = 0;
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

describe("requestPublicUrl", () => {
  it("rejects HTTP and non-network URLs", async () => {
    for (const url of ["http://example.com", "file:///etc/passwd"]) {
      await expect(requestPublicUrl(url, REQUEST_OPTIONS), url).rejects.toThrow(
        "URL must start with https://",
      );
    }

    expect(networkMocks.lookup).not.toHaveBeenCalled();
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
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
    expect(networkMocks.httpRequest).not.toHaveBeenCalled();
    expect(networkMocks.httpsRequest).not.toHaveBeenCalled();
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

    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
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
    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);

    const requestOptions = networkMocks.requestOptions[0]!;
    expect(requestOptions.agent).toBe(false);
    expect(requestOptions.lookup).toBeTypeOf("function");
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
  });

  it("rejects private redirect targets without requesting them", async () => {
    queueResponse({
      headers: { location: "https://169.254.169.254/latest/meta-data" },
      status: 302,
    });

    await expect(requestPublicUrl("https://example.com", REQUEST_OPTIONS)).rejects.toThrow(
      "URL must not target localhost, private, link-local, or reserved IP addresses",
    );

    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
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

    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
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
    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(11);
    expect(networkMocks.lookup).toHaveBeenCalledTimes(11);
    expect(networkMocks.requestUrls[10]).toEqual(new URL("https://example.com/redirect-10"));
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
  });

  it("invokes onRedirect before requesting the redirect target and stops when it throws", async () => {
    queueResponse({
      headers: { location: "https://blocked.example/exfil" },
      status: 302,
    });

    const onRedirect = vi.fn(({ from, redirectCount, to }) => {
      expect(from.toString()).toBe("https://allowed.example/start");
      expect(redirectCount).toBe(1);
      expect(to.toString()).toBe("https://blocked.example/exfil");
      throw new Error("Redirect blocked by policy.");
    });

    await expect(
      requestPublicUrl("https://allowed.example/start", { ...REQUEST_OPTIONS, onRedirect }),
    ).rejects.toThrow("Redirect blocked by policy.");

    expect(onRedirect).toHaveBeenCalledTimes(1);
    expect(networkMocks.httpsRequest).toHaveBeenCalledTimes(1);
  });
});

function queueResponse(response: MockResponse): void {
  networkMocks.httpsRequest.mockImplementationOnce(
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
              const rawHeaders: string[] = [];
              for (const [key, value] of Object.entries(response.headers ?? {})) {
                rawHeaders.push(key, value);
              }
              const body = response.body ?? "";
              const res = Object.assign(Readable.from(body.length > 0 ? [Buffer.from(body)] : []), {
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

async function connectThroughLookup(
  input: URL,
  publicLookup: LookupFunction | undefined,
): Promise<void> {
  const hostname = input.hostname.replace(/^\[(.*)\]$/u, "$1");
  if (isIP(hostname) !== 0) {
    return;
  }

  const addresses = await runLookup(publicLookup, hostname);
  networkMocks.socketAddresses.push(addresses);
}
