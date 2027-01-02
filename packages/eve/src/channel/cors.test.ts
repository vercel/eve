import { expect, it } from "vitest";
import {
  buildChannelCorsHeaders,
  isChannelCorsPreflightRequest,
  normalizeChannelCors,
} from "#channel/cors.js";

it.each(["https://client.example", ["https://client.example"]])(
  "normalizes a declared origin to the compiled origin list: %j",
  (origin) => {
    expect(normalizeChannelCors({ origin })).toEqual({ origin: ["https://client.example"] });
  },
);

it("rejects an empty single origin rather than compiling an unusable policy", () => {
  expect(() => normalizeChannelCors({ origin: "" })).toThrow(/non-empty origin/);
});

it.each([
  [
    { allowedHeaders: ["x-api-key"] },
    /"allowedHeaders" is no longer supported\. Use "allowHeaders"/,
  ],
  [{ exposedHeaders: ["x-eve"] }, /"exposedHeaders" is no longer supported\. Use "exposeHeaders"/],
  [
    { preflightStatus: 204 },
    /"preflightStatus" is no longer supported\. Use "preflight\.statusCode"/,
  ],
  [
    { allowHeader: ["x-api-key"] },
    /Unknown channel cors option "allowHeader"\. Supported options: .*allowHeaders/,
  ],
])("rejects an unsupported option instead of falling back to defaults: %j", (cors, message) => {
  expect(() => normalizeChannelCors(cors as never)).toThrow(message);
});

it("builds preflight headers with wildcard allowHeaders/methods, credential reflection, Vary, and null-origin guard", () => {
  const credentialedCors = normalizeChannelCors({
    allowHeaders: "*",
    credentials: true,
    exposeHeaders: "*",
    maxAge: 600,
    methods: "*",
    origin: ["https://app.example", "null"],
  })!;

  const preflight = new Request("https://eve.example/stream", {
    headers: {
      "access-control-request-headers": "authorization, content-type",
      "access-control-request-method": "POST",
      origin: "https://app.example",
    },
    method: "OPTIONS",
  });
  expect(isChannelCorsPreflightRequest(preflight)).toBe(true);

  const preflightHeaders = buildChannelCorsHeaders(preflight, credentialedCors);
  expect(preflightHeaders.get("access-control-allow-origin")).toBe("https://app.example");
  expect(preflightHeaders.get("access-control-allow-credentials")).toBe("true");
  expect(preflightHeaders.get("access-control-allow-methods")).toBe("POST");
  expect(preflightHeaders.get("access-control-allow-headers")).toBe("authorization, content-type");
  expect(preflightHeaders.get("access-control-max-age")).toBe("600");
  expect(preflightHeaders.get("access-control-expose-headers")).toBeNull();
  expect(preflightHeaders.get("vary")).toContain("Origin");
  expect(preflightHeaders.get("vary")).toContain("Access-Control-Request-Method");
  expect(preflightHeaders.get("vary")).toContain("Access-Control-Request-Headers");

  const nullOriginRequest = new Request("https://eve.example/stream", {
    headers: { origin: "null" },
    method: "GET",
  });
  const nullHeaders = buildChannelCorsHeaders(nullOriginRequest, credentialedCors);
  expect(nullHeaders.get("access-control-allow-origin")).toBe("null");
  expect(nullHeaders.get("access-control-allow-credentials")).toBeNull();
  expect(nullHeaders.get("access-control-expose-headers")).toBeNull();

  const openCors = normalizeChannelCors({ allowHeaders: "*", exposeHeaders: "*", methods: "*" })!;
  const openPreflight = buildChannelCorsHeaders(
    new Request("https://eve.example/stream", {
      headers: { origin: "https://any.example" },
      method: "OPTIONS",
    }),
    openCors,
  );
  expect(openPreflight.get("access-control-allow-origin")).toBe("*");
  expect(openPreflight.get("access-control-allow-methods")).toBe("*");
  expect(openPreflight.get("access-control-allow-headers")).toBe("*");
});
