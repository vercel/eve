import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dnsAddresses = new Map<string, readonly LookupAddress[]>();
const pinnedConnections: Array<{ readonly address: string; readonly family: number }> = [];

vi.mock("node:dns", () => ({
  lookup: (
    hostname: string,
    _options: unknown,
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ) => {
    const resolved = dnsAddresses.get(hostname);
    if (resolved === undefined) {
      const error = Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
      callback(error, []);
      return;
    }
    callback(null, [...resolved]);
  },
}));

vi.mock("node:http", () => ({
  default: {
    request: (
      url: URL,
      options: RequestOptions,
      onResponse: (res: IncomingMessage) => void,
    ): ClientRequest => createFakeRequest(url, options, onResponse),
  },
}));

vi.mock("node:https", () => ({
  default: {
    request: (
      url: URL,
      options: RequestOptions,
      onResponse: (res: IncomingMessage) => void,
    ): ClientRequest => createFakeRequest(url, options, onResponse),
  },
}));

import {
  assertPublicHostname,
  requestPublicDestination,
  streamPublicDestination,
  UnsafeDestinationError,
} from "#execution/public-destination.js";

function createFakeRequest(
  url: URL,
  options: RequestOptions,
  onResponse: (res: IncomingMessage) => void,
): ClientRequest {
  const req = new EventEmitter() as ClientRequest & {
    destroyed: boolean;
    destroy: () => ClientRequest;
    end: () => ClientRequest;
  };
  req.destroyed = false;
  req.destroy = () => {
    req.destroyed = true;
    return req;
  };
  req.end = () => {
    queueMicrotask(() => {
      options.lookup!(url.hostname, {}, (error, address, family) => {
        if (error !== null) {
          req.emit("error", error);
          return;
        }
        pinnedConnections.push({ address: String(address), family: Number(family) });
        const res = Readable.from([Buffer.from("ok")]) as IncomingMessage;
        res.statusCode = 200;
        res.statusMessage = "OK";
        res.rawHeaders = ["content-type", "text/plain"];
        Object.defineProperty(res, "complete", { value: true });
        onResponse(res);
      });
    });
    return req;
  };
  return req;
}

describe("public-destination allowPrivateNetworks DNS pinning", () => {
  beforeEach(() => {
    dnsAddresses.clear();
    pinnedConnections.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows private DNS targets (RFC1918, Tailscale, ULA) only when allowPrivateNetworks is true", async () => {
    const cases: ReadonlyArray<readonly [string, LookupAddress]> = [
      ["internal-billing-123.us-east-1.elb.amazonaws.com", { address: "10.0.0.5", family: 4 }],
      ["192.168.4.72.nip.io", { address: "192.168.4.72", family: 4 }],
      ["peer.tailnet-1234.ts.net", { address: "100.100.1.5", family: 4 }],
      ["ula.corp.acme.com", { address: "fd12:3456::1", family: 6 }],
    ];

    for (const [hostname, resolved] of cases) {
      dnsAddresses.set(hostname, [resolved]);

      await expect(
        requestPublicDestination(
          `https://${hostname}/v1/health`,
          { allowLoopback: false },
          { maxResponseSize: 1024 },
        ),
      ).rejects.toBeInstanceOf(UnsafeDestinationError);

      await expect(
        streamPublicDestination(`https://${hostname}/stream`, { allowLoopback: false }),
      ).rejects.toBeInstanceOf(UnsafeDestinationError);

      const response = await requestPublicDestination(
        `https://${hostname}/v1/health`,
        { allowLoopback: false, allowPrivateNetworks: true },
        { maxResponseSize: 1024 },
      );
      expect(await response.text()).toBe("ok");

      const streamed = await streamPublicDestination(`https://${hostname}/stream`, {
        allowLoopback: false,
        allowPrivateNetworks: true,
      });
      expect(await streamed.text()).toBe("ok");
    }

    expect(pinnedConnections.map((entry) => entry.address)).toEqual([
      "10.0.0.5",
      "10.0.0.5",
      "192.168.4.72",
      "192.168.4.72",
      "100.100.1.5",
      "100.100.1.5",
      "fd12:3456::1",
      "fd12:3456::1",
    ]);
  });

  it("still refuses cloud metadata, link-local, unspecified, and mixed DNS responses when allowPrivateNetworks is true", async () => {
    const blockedCases: ReadonlyArray<readonly [string, readonly LookupAddress[]]> = [
      ["imds.corp.acme.com", [{ address: "169.254.169.254", family: 4 }]],
      ["mapped-imds.corp.acme.com", [{ address: "::ffff:169.254.169.254", family: 6 }]],
      ["linklocal.corp.acme.com", [{ address: "fe80::1", family: 6 }]],
      ["imds-v6.corp.acme.com", [{ address: "fd00:ec2::254", family: 6 }]],
      ["alibaba-imds.corp.acme.com", [{ address: "100.100.100.200", family: 4 }]],
      ["zero-v4.corp.acme.com", [{ address: "0.0.0.0", family: 4 }]],
      ["zero-v6.corp.acme.com", [{ address: "::", family: 6 }]],
      [
        "mixed.corp.acme.com",
        [
          { address: "10.0.0.5", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      ],
    ];

    for (const [hostname, resolved] of blockedCases) {
      dnsAddresses.set(hostname, resolved);

      await expect(
        requestPublicDestination(
          `https://${hostname}/latest`,
          { allowLoopback: true, allowPrivateNetworks: true },
          { maxResponseSize: 1024 },
        ),
        hostname,
      ).rejects.toBeInstanceOf(UnsafeDestinationError);

      await expect(
        streamPublicDestination(`https://${hostname}/stream`, {
          allowLoopback: true,
          allowPrivateNetworks: true,
        }),
        hostname,
      ).rejects.toBeInstanceOf(UnsafeDestinationError);
    }

    expect(pinnedConnections).toEqual([]);
  });

  it("honors allowPrivateNetworks in assertPublicHostname while always refusing metadata literals", () => {
    expect(() =>
      assertPublicHostname("10.0.0.5", { allowLoopback: false, allowPrivateNetworks: true }),
    ).not.toThrow();
    expect(() =>
      assertPublicHostname("100.100.1.5", { allowLoopback: false, allowPrivateNetworks: true }),
    ).not.toThrow();
    expect(() =>
      assertPublicHostname("fd12:3456::1", { allowLoopback: false, allowPrivateNetworks: true }),
    ).not.toThrow();
    for (const literal of [
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "fe80::1",
      "fd00:ec2::254",
      "100.100.100.200",
      "0.0.0.0",
      "::",
    ]) {
      expect(
        () => assertPublicHostname(literal, { allowLoopback: true, allowPrivateNetworks: true }),
        literal,
      ).toThrow(UnsafeDestinationError);
    }
  });
});
