import type { IncomingHttpHeaders } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER as ADDRESS,
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER as SIGNATURE,
  resolveDevelopmentClientAddress,
  stampProxyClientAddress,
} from "#internal/nitro/dev-proxy-provenance.js";

const SECRET = "proxy-secret";
const SECRETS = new Set([SECRET]);

function stamped(peer: string, headers: IncomingHttpHeaders = {}): IncomingHttpHeaders {
  stampProxyClientAddress(headers, peer, SECRETS);
  return headers;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("development proxy provenance", () => {
  it("resolves a signed LAN client forwarded over loopback and strips the stamp", () => {
    const headers = stamped("192.0.2.10", { "x-forwarded-host": "192.168.1.5:3000" });
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRETS)).toBe("192.0.2.10");
    expect(headers[ADDRESS]).toBeUndefined();
    expect(headers[SIGNATURE]).toBeUndefined();
  });

  it("overwrites provenance, including duplicated headers, that a LAN client sends", () => {
    const headers = stamped("192.0.2.10", {
      [ADDRESS]: "127.0.0.1, 127.0.0.1",
      [SIGNATURE]: "forged, forged",
    });
    expect(headers[ADDRESS]).toBe("192.0.2.10");
  });

  it("keeps valid provenance across a chained loopback hop", () => {
    const headers = stamped("127.0.0.1", stamped("192.0.2.10"));
    expect(resolveDevelopmentClientAddress(headers, "::1", SECRETS)).toBe("192.0.2.10");
  });

  it.each([
    ["x-forwarded-host", "localhost:3000"],
    ["x-forwarded-for", "127.0.0.1"],
    ["forwarded", "for=127.0.0.1"],
    ["via", "1.1 proxy"],
  ])("fails closed for an unsigned loopback hop carrying %s", (name, value) => {
    expect(resolveDevelopmentClientAddress({ [name]: value }, "127.0.0.1", SECRETS)).toBeNull();
    expect(resolveDevelopmentClientAddress({ [name]: value }, "127.0.0.1", new Set())).toBeNull();
  });

  it("fails closed for provenance signed with another secret", () => {
    const headers: IncomingHttpHeaders = { "x-forwarded-host": "localhost:3000" };
    stampProxyClientAddress(headers, "127.0.0.1", new Set(["other-secret"]));
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRETS)).toBeNull();
  });

  it("accepts provenance signed for several eve dev servers", () => {
    const headers: IncomingHttpHeaders = { "x-forwarded-host": "localhost:3000" };
    stampProxyClientAddress(headers, "192.0.2.10", new Set(["other-secret", SECRET]));
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRETS)).toBe("192.0.2.10");
  });

  it("uses the socket peer for direct callers and callers from other machines", () => {
    expect(resolveDevelopmentClientAddress({}, "127.0.0.1", SECRETS)).toBe("127.0.0.1");
    expect(resolveDevelopmentClientAddress(stamped("127.0.0.1"), "192.0.2.10", SECRETS)).toBe(
      "192.0.2.10",
    );
  });

  it("does not stamp a forwarded hop it cannot verify", () => {
    const headers = stamped("127.0.0.1", { "x-forwarded-for": "192.0.2.10" });
    expect(headers[ADDRESS]).toBeUndefined();
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRETS)).toBeNull();
  });

  it("reads the client vercel dev appends to x-forwarded-for", () => {
    vi.stubEnv("__VERCEL_DEV_RUNNING", "1");
    const resolve = (forwardedFor?: string) =>
      resolveDevelopmentClientAddress(
        { "x-forwarded-for": forwardedFor, "x-real-ip": "127.0.0.1" },
        "127.0.0.1",
        new Set(),
      );
    expect(resolve("127.0.0.1")).toBe("127.0.0.1");
    expect(resolve("127.0.0.1, 192.0.2.10")).toBe("192.0.2.10");
    expect(resolve("192.0.2.10, 127.0.0.1")).toBe("192.0.2.10");
    expect(resolve(undefined)).toBeNull();

    const forged = stamped("127.0.0.1", { "x-forwarded-for": "127.0.0.1, 192.0.2.10" });
    expect(resolveDevelopmentClientAddress(forged, "127.0.0.1", SECRETS)).toBe("192.0.2.10");
  });
});
