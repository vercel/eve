import { describe, expect, it } from "vitest";

import {
  DEVELOPMENT_CLIENT_ADDRESS_HEADER,
  DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER,
  DEVELOPMENT_CLIENT_UNVERIFIED_HEADER,
  readTrustedDevelopmentClient,
  readTrustedDevelopmentClientAddress,
  stampDevelopmentClientAddress,
  timingSafeEqualStrings,
} from "#internal/nitro/dev-client-address.js";

const SECRET = "test-transport-secret";

describe("development client address metadata", () => {
  it("round-trips a stamped address through signature verification", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBe("192.168.1.5");
  });

  it("strips forged public copies before stamping", () => {
    const headers = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    });
    stampDevelopmentClientAddress(headers, "10.0.0.9", SECRET);
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER)).toBe("10.0.0.9");
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBe("10.0.0.9");
  });

  it("stamps Node request headers used by WebSocket upgrades", () => {
    const headers = {
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    };
    stampDevelopmentClientAddress(headers, "10.0.0.9", SECRET);

    expect(headers[DEVELOPMENT_CLIENT_ADDRESS_HEADER]).toBe("10.0.0.9");
    expect(headers[DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]).not.toBe("forged");
    expect(readTrustedDevelopmentClientAddress(new Headers(headers), SECRET)).toBe("10.0.0.9");
  });

  it("drops the metadata entirely when no secret or address is available", () => {
    const headers = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    });
    stampDevelopmentClientAddress(headers, undefined, SECRET);
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER)).toBeNull();
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER)).toBeNull();
  });

  it("rejects a tampered address or signature", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    headers.set(DEVELOPMENT_CLIENT_ADDRESS_HEADER, "203.0.113.7");
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBeUndefined();

    const forged = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "not-a-signature",
    });
    expect(readTrustedDevelopmentClientAddress(forged, SECRET)).toBeUndefined();
  });

  it("carries an unverified client as a signed marker without an address", () => {
    const headers = new Headers({ [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7" });
    stampDevelopmentClientAddress(headers, null, SECRET);
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER)).toBeNull();
    expect(readTrustedDevelopmentClient(headers, SECRET)).toBeNull();
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBeUndefined();

    const forged = new Headers({
      [DEVELOPMENT_CLIENT_UNVERIFIED_HEADER]: "1",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "not-a-signature",
    });
    expect(readTrustedDevelopmentClient(forged, SECRET)).toBeUndefined();
  });

  it("rejects verification without a secret", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    expect(readTrustedDevelopmentClientAddress(headers, undefined)).toBeUndefined();
    expect(readTrustedDevelopmentClientAddress(headers, "")).toBeUndefined();
  });

  it("compares strings without length leakage", () => {
    expect(timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(timingSafeEqualStrings("abc", "abcd")).toBe(false);
    expect(timingSafeEqualStrings("", "x")).toBe(false);
  });
});
