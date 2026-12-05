import type { IncomingHttpHeaders } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEVELOPMENT_CLIENT_ADDRESS_HEADER as ADDRESS,
  DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER as SIGNATURE,
  stampDevelopmentClientAddress,
} from "#internal/nitro/dev-client-address.js";
import { resolveDevelopmentClientAddress } from "#internal/nitro/dev-proxy-provenance.js";

const SECRET = "proxy-secret";

function stamped(
  address: string,
  headers: IncomingHttpHeaders = {},
  secret = SECRET,
): IncomingHttpHeaders {
  stampDevelopmentClientAddress(headers, address, secret);
  return headers;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("development proxy provenance", () => {
  it("resolves a signed LAN client forwarded over loopback", () => {
    const headers = stamped("192.0.2.10", { "x-forwarded-host": "192.168.1.5:3000" });
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBe("192.0.2.10");
  });

  it("refuses provenance a LAN client forges, including duplicated headers", () => {
    const headers = {
      [ADDRESS]: "127.0.0.1, 127.0.0.1",
      [SIGNATURE]: "forged, forged",
      "x-forwarded-for": "127.0.0.1",
    };
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBeNull();
    expect(resolveDevelopmentClientAddress(headers, "192.0.2.10", SECRET)).toBe("192.0.2.10");
  });

  it.each([
    ["x-forwarded-host", "localhost:3000"],
    ["x-forwarded-for", "127.0.0.1"],
    ["forwarded", "for=127.0.0.1"],
    ["via", "1.1 proxy"],
  ])("fails closed for an unsigned loopback hop carrying %s", (name, value) => {
    expect(resolveDevelopmentClientAddress({ [name]: value }, "127.0.0.1", SECRET)).toBeNull();
  });

  it("fails closed for provenance signed with another secret", () => {
    const headers = stamped("127.0.0.1", { "x-forwarded-host": "localhost:3000" }, "other");
    expect(resolveDevelopmentClientAddress(headers, "127.0.0.1", SECRET)).toBeNull();
  });

  it("uses the socket peer for direct callers and callers from other machines", () => {
    expect(resolveDevelopmentClientAddress({}, "127.0.0.1", SECRET)).toBe("127.0.0.1");
    expect(resolveDevelopmentClientAddress(stamped("127.0.0.1"), "192.0.2.10", SECRET)).toBe(
      "192.0.2.10",
    );
  });

  it("reads the client vercel dev appends to x-forwarded-for", () => {
    vi.stubEnv("__VERCEL_DEV_RUNNING", "1");
    const resolve = (forwardedFor?: string) =>
      resolveDevelopmentClientAddress(
        { "x-forwarded-for": forwardedFor, "x-real-ip": "127.0.0.1" },
        "127.0.0.1",
        "",
      );
    expect(resolve("127.0.0.1")).toBe("127.0.0.1");
    expect(resolve("127.0.0.1, 192.0.2.10")).toBe("192.0.2.10");
    expect(resolve("192.0.2.10, 127.0.0.1")).toBe("192.0.2.10");
    expect(resolve(undefined)).toBeNull();

    const forged = stamped("127.0.0.1", { "x-forwarded-for": "127.0.0.1, 192.0.2.10" });
    expect(resolveDevelopmentClientAddress(forged, "127.0.0.1", SECRET)).toBe("192.0.2.10");
  });
});
