import type { IncomingHttpHeaders } from "node:http";

import { describe, expect, it } from "vitest";

import {
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER as ADDRESS,
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER as SIGNATURE,
  resolveDevelopmentClientAddress,
  stampProxyClientAddress,
  UNKNOWN_PROXIED_CLIENT_ADDRESS,
} from "#internal/nitro/dev-proxy-provenance.js";

const SECRET = "proxy-secret";

function stamped(peer: string, headers: IncomingHttpHeaders = {}): IncomingHttpHeaders {
  stampProxyClientAddress(headers, peer, new Set([SECRET]));
  return headers;
}

describe("development proxy provenance", () => {
  it("resolves a signed LAN client forwarded over loopback", () => {
    const headers = stamped("192.0.2.10", { "x-forwarded-host": "192.168.1.5:3000" });
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBe("192.0.2.10");
    expect(headers[ADDRESS]).toBeUndefined();
    expect(headers[SIGNATURE]).toBeUndefined();
  });

  it("overwrites provenance a non-loopback client forges", () => {
    const headers = stamped("192.0.2.10", { [ADDRESS]: "127.0.0.1", [SIGNATURE]: "forged" });
    expect(headers[ADDRESS]).toBe("192.0.2.10");
  });

  it("keeps valid provenance across a chained loopback hop", () => {
    const headers = stamped("127.0.0.1", stamped("192.0.2.10"));
    expect(resolveDevelopmentClientAddress(headers, "::1", SECRET)).toBe("192.0.2.10");
  });

  it.each([
    ["x-forwarded-host", "localhost:3000"],
    ["x-forwarded-for", "127.0.0.1"],
    ["forwarded", "for=127.0.0.1"],
    ["via", "1.1 proxy"],
  ])("treats an unsigned loopback hop carrying %s as an unknown client", (name, value) => {
    expect(resolveDevelopmentClientAddress({ [name]: value }, "127.0.0.1", SECRET)).toBe(
      UNKNOWN_PROXIED_CLIENT_ADDRESS,
    );
  });

  it("rejects provenance signed with another secret", () => {
    const headers: IncomingHttpHeaders = { "x-forwarded-host": "localhost:3000" };
    stampProxyClientAddress(headers, "127.0.0.1", new Set(["other-secret"]));
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBe(
      UNKNOWN_PROXIED_CLIENT_ADDRESS,
    );
  });

  it("accepts provenance signed for several eve dev servers", () => {
    const headers: IncomingHttpHeaders = {};
    stampProxyClientAddress(headers, "192.0.2.10", new Set(["other-secret", SECRET]));
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBe("192.0.2.10");
  });

  it("uses the socket peer for direct callers and when no proxy is trusted", () => {
    expect(resolveDevelopmentClientAddress({}, "127.0.0.1", SECRET)).toBe("127.0.0.1");
    expect(resolveDevelopmentClientAddress(stamped("127.0.0.1"), "192.0.2.10", SECRET)).toBe(
      "192.0.2.10",
    );
    const headers = stamped("192.0.2.10", { "x-forwarded-host": "localhost:3000" });
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(headers[ADDRESS]).toBeUndefined();
  });
});
