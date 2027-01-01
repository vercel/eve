import { describe, expect, it } from "vitest";

import {
  createEveVercelRoutePathBlockRoute,
  EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE,
  extractRawRequestPathname,
  hasUnsafeEveRoutePrefixPath,
  hasUnsafeEveRoutePath,
  hasUnsafePublicEveRoutePath,
  joinEveRoutePath,
  normalizePublicEveRoutePath,
} from "#shared/eve-route-path.js";

describe("joinEveRoutePath", () => {
  it("maps an internal route onto a compact named-agent mount", () => {
    expect(joinEveRoutePath("/eve/support", "/eve/v1/session")).toBe("/eve/support/v1/session");
  });

  it("appends an internal route to ordinary mounts unchanged", () => {
    expect(joinEveRoutePath("/api/support", "/eve/v1/session")).toBe("/api/support/eve/v1/session");
  });

  it("does not duplicate the protocol base", () => {
    expect(joinEveRoutePath("/eve/support/v1", "/eve/v1/session")).toBe("/eve/support/v1/session");
    expect(joinEveRoutePath("/eve/v1", "/eve/v1/board")).toBe("/eve/v1/board");
  });
});

describe("normalizePublicEveRoutePath", () => {
  it("maps a compact named-agent route to its internal route", () => {
    expect(normalizePublicEveRoutePath("/eve/support/v1/callback/token")).toBe(
      "/eve/v1/callback/token",
    );
  });

  it("preserves ordinary and internal routes", () => {
    expect(normalizePublicEveRoutePath("/api/support/v1/callback/token")).toBe(
      "/api/support/v1/callback/token",
    );
    expect(normalizePublicEveRoutePath("/eve/v1/callback/token")).toBe("/eve/v1/callback/token");
  });
});

describe("hasUnsafeEveRoutePath", () => {
  it.each([
    "/eve/v1/.",
    "/eve/v1/..",
    "/eve/v1/./health",
    "/eve/v1/../secret",
    "/eve/v1/../../secret",
    "/eve/v1/session/../health",
    "/eve/v1/..?x=1",
    "/eve/v1/..#frag",
    "/eve/v1/..%0b",
    "/eve/v1/..%0B",
    "/eve/v1/..%1f",
    "/eve/v1/..%7f",
    "/eve/v1/..\u000b",
    "/eve/v1/..\u007f",
    "/eve/v1/%2e",
    "/eve/v1/%2E",
    "/eve/v1/%2e%2e",
    "/eve/v1/%2e%2e/%2e%2e/secret",
    "/eve/v1/%2E%2E/secret",
    "/eve/v1/.%2e/secret",
    "/eve/v1/%2e./secret",
    "/eve/v1/.%2E/secret",
    "/eve/v1/%2E./secret",
    "/eve/v1/%2e%2e%2fsecret",
    "/eve/v1/%2e%2e%2Fsecret",
    "/eve/v1/a%2f..",
    "/eve/v1/a%2F.",
    "/eve/v1/a%2f%2e%2e%2fb",
    "/eve/v1/a\\b",
    "/eve/v1/..\\..\\secret",
    "/eve/v1/a%5cb",
    "/eve/v1/a%5Cb",
    "/eve/v1/a\0b",
    "/eve/v1/a%00b",
    "/eve/v1/.%09./.%09./secret",
    "/eve/v1/.%0a./secret",
    "/eve/v1/.%0A./secret",
    "/eve/v1/.%0d./secret",
    "/eve/v1/.%0D./secret",
    "/eve/v1/.\t./.\t./secret",
    "/eve/v1/.\r./.\r./secret",
    "/eve/v1/.\n./.\n./secret",
    ".",
    "..",
    "../secret",
    "%2e%2e%2fsecret",
  ])("flags unsafe path %j", (pathname) => {
    expect(hasUnsafeEveRoutePath(pathname)).toBe(true);
  });

  it.each([
    "/eve/v1/health",
    "/eve/v1/sessions/a..b",
    "/eve/v1/sessions/.hidden",
    "/eve/v1/sessions/hidden.",
    "/eve/v1/sessions/...",
    "/eve/v1/sessions/..%2e",
    "/eve/v1/sessions/%2e..",
    "/eve/v1/sessions/a%2e%2eb",
    "/eve/v1/sessions/100%25",
    "/eve/v1/connections/extensions%2Fcrm/callback",
    "/eve/v1/connections/extensions%2Fv1.2/callback",
    "/eve/v1/session?next=../../etc/passwd&dir=a\\b",
    "/eve/v1/session?next=a%09b",
    "/eve/v1/session#../frag",
  ])("allows legitimate path %j", (pathname) => {
    expect(hasUnsafeEveRoutePath(pathname)).toBe(false);
  });
});

describe("EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE", () => {
  const pattern = new RegExp(EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE.src);

  it("returns 404 for unsafe paths under /eve/v1/", () => {
    expect(EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE.status).toBe(404);
    expect(EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE.headers).toEqual({ "cache-control": "no-store" });
    for (const unsafe of [
      "/eve/v1/.",
      "/eve/v1/..",
      "/eve/v1/../../secret",
      "/eve/v1/%2e%2e/%2e%2e/secret",
      "/eve/v1/.%2e/secret",
      "/eve/v1/%2e./secret",
      "/eve/v1/%2e%2e%2fsecret",
      "/eve/v1/a%2f..",
      "/eve/v1/a%2f%2e%2e%2fb",
      "/eve/v1/a\\b",
      "/eve/v1/a%5cb",
      "/eve/v1/a%5Cb",
      "/eve/v1/a\0b",
      "/eve/v1/a%00b",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
    ]) {
      expect(pattern.test(unsafe), unsafe).toBe(true);
    }
  });

  it("does not match legitimate /eve/v1/ paths or non-eve paths", () => {
    for (const safe of [
      "/eve/v1/health",
      "/eve/v1/sessions/a..b",
      "/eve/v1/sessions/.hidden",
      "/eve/v1/sessions/...",
      "/eve/v1/connections/extensions%2Fcrm/callback",
      "/eve/v1/connections/extensions%2Fv1.2/callback",
      "/other/..",
      "/eve/v1-docs/..",
      "/eve/v1",
    ]) {
      expect(pattern.test(safe), safe).toBe(false);
    }
  });

  it("scopes generated block routes to named-agent protocol prefixes", () => {
    const billingRoute = createEveVercelRoutePathBlockRoute("/eve/billing/v1");
    const billingPattern = new RegExp(billingRoute.src);

    expect(billingRoute.status).toBe(404);
    expect(billingRoute.headers).toEqual({ "cache-control": "no-store" });
    for (const unsafe of [
      "/eve/billing/v1/../../.well-known/workflow/v1/flow",
      "/eve/billing/v1/%2e%2e/%2e%2e/secret",
      "/eve/billing/v1/..\\..\\secret",
      "/eve/billing/v1/%00",
      "/eve/billing/v1/.%09./.%09./secret",
      "/eve/billing/v1/.%0A./secret",
      "/eve/billing/v1/.\r./.\r./secret",
      "/eve/billing/v1/.\n./.\n./secret",
    ]) {
      expect(billingPattern.test(unsafe), unsafe).toBe(true);
    }
    for (const safe of [
      "/eve/billing/v1/health",
      "/eve/billing/v1/extensions%2Fcrm",
      "/eve/v1/../../secret",
      "/eve/billing/v1-docs/..",
    ]) {
      expect(billingPattern.test(safe), safe).toBe(false);
    }
  });
});

describe("prefix path helpers", () => {
  it("extracts raw pathnames without normalizing dot-segments or backslashes", () => {
    expect(extractRawRequestPathname("/eve/v1/../../secret?a=1")).toBe("/eve/v1/../../secret");
    expect(extractRawRequestPathname("https://app.example.com/eve/v1/%2e%2e/secret#frag")).toBe(
      "/eve/v1/%2e%2e/secret",
    );
    expect(extractRawRequestPathname("https://app.example.com/eve/v1/..\\secret")).toBe(
      "/eve/v1/..\\secret",
    );
    expect(extractRawRequestPathname("https://app.example.com\\eve\\v1")).toBe("\\eve\\v1");
  });

  it("scopes prefix path checks to exact prefix boundaries", () => {
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1/../../secret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1\\..\\secret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1%5c..%5csecret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1%2f..%2fsecret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1/.%09./.%09./secret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1%09/../secret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1\t/../secret", "/eve/v1")).toBe(true);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1-docs/..", "/eve/v1")).toBe(false);
    expect(hasUnsafeEveRoutePrefixPath("/eve/v1/sessions/a..b", "/eve/v1")).toBe(false);
    expect(hasUnsafePublicEveRoutePath("/eve/support/v1/%2e%2e/secret")).toBe(true);
    expect(hasUnsafePublicEveRoutePath("/eve/support/v1/.%09./.%09./secret")).toBe(true);
    expect(hasUnsafePublicEveRoutePath("/eve/support/v1/sessions/a..b")).toBe(false);
    expect(hasUnsafePublicEveRoutePath("/api/other/..")).toBe(false);
  });

  it("checks root and named-agent public route prefixes independently", () => {
    expect(hasUnsafePublicEveRoutePath("/eve/v1/v1foo/../../secret")).toBe(true);
    expect(hasUnsafePublicEveRoutePath("/eve/v1/v1foo/health")).toBe(false);
    expect(hasUnsafePublicEveRoutePath("/eve/v1-docs/..")).toBe(false);
    expect(hasUnsafePublicEveRoutePath("/eve/v1-docs/v1/../../secret")).toBe(true);
    expect(hasUnsafePublicEveRoutePath("/eve/support/v1/v1foo/../../secret")).toBe(true);
  });
});
