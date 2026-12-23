import { describe, expect, it } from "vitest";

import { isSandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";

describe("isSandboxNetworkPolicy", () => {
  it.each(["allow-all", "deny-all"])("accepts %s", (policy) => {
    expect(isSandboxNetworkPolicy(policy)).toBe(true);
  });

  it("accepts domain, subnet, matcher, transform, forwarding, and response rules", () => {
    expect(
      isSandboxNetworkPolicy({
        allow: {
          "api.example.com": [
            {
              match: {
                headers: [{ key: { exact: "authorization" } }],
                method: ["POST"],
                path: { startsWith: "/v1/" },
              },
              transform: [{ headers: { authorization: "Bearer secret" } }],
            },
            {
              response: {
                body: '{"error":"forbidden"}',
                contentType: "application/json",
                headers: { "x-reason": "blocked" },
                statusCode: 403,
              },
            },
          ],
          "edge.example.com": [
            { response: { statusCode: 200 } },
            { response: { statusCode: 204 } },
            { response: { statusCode: 205 } },
            { response: { statusCode: 304 } },
            { response: { contentType: "text/plain", statusCode: 404 } },
            { response: { body: "", contentType: "text/plain", statusCode: 599 } },
          ],
          "proxy.example.com": [{ forwardURL: "https://proxy.example.com" }],
        },
        subnets: { allow: ["10.0.0.0/8"], deny: ["10.1.0.0/16"] },
      }),
    ).toBe(true);
  });

  it.each([
    undefined,
    null,
    "invalid",
    { allow: [1] },
    { allow: { "api.example.com": [{}] } },
    { allow: { "api.example.com": [{ forwardURL: 1 }] } },
    { allow: { "api.example.com": [{ forwardURL: "https://proxy", transform: [] }] } },
    { allow: { "api.example.com": [{ response: { statusCode: 403 }, transform: [] }] } },
    {
      allow: {
        "api.example.com": [{ forwardURL: "https://proxy", response: { statusCode: 403 } }],
      },
    },
    {
      allow: {
        "api.example.com": [
          { forwardURL: "https://proxy", response: { statusCode: 403 }, transform: [] },
        ],
      },
    },
    { allow: { "api.example.com": [{ response: null }] } },
    { allow: { "api.example.com": [{ response: "403" }] } },
    { allow: { "api.example.com": [{ response: [] }] } },
    { allow: { "api.example.com": [{ response: {} }] } },
    { allow: { "api.example.com": [{ response: { extra: true, statusCode: 403 } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: "403" } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: 199 } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: 600 } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: 200.5 } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: Number.NaN } }] } },
    { allow: { "api.example.com": [{ response: { statusCode: Number.POSITIVE_INFINITY } }] } },
    { allow: { "api.example.com": [{ response: { body: "denied", statusCode: 403 } }] } },
    { allow: { "api.example.com": [{ response: { body: "", statusCode: 403 } }] } },
    {
      allow: {
        "api.example.com": [{ response: { body: 1, contentType: "text/plain", statusCode: 403 } }],
      },
    },
    { allow: { "api.example.com": [{ response: { contentType: 1, statusCode: 403 } }] } },
    {
      allow: {
        "api.example.com": [{ response: { body: "", contentType: "text/plain", statusCode: 204 } }],
      },
    },
    {
      allow: {
        "api.example.com": [{ response: { body: "", contentType: "text/plain", statusCode: 205 } }],
      },
    },
    {
      allow: {
        "api.example.com": [{ response: { body: "", contentType: "text/plain", statusCode: 304 } }],
      },
    },
    {
      allow: {
        "api.example.com": [{ response: { headers: { "x-reason": 1 }, statusCode: 403 } }],
      },
    },
    { allow: { "api.example.com": [{ response: { headers: ["x-reason"], statusCode: 403 } }] } },
    {
      allow: {
        "api.example.com": [{ response: { headers: { Connection: "close" }, statusCode: 403 } }],
      },
    },
    {
      allow: {
        "api.example.com": [{ response: { headers: { "content-length": "0" }, statusCode: 403 } }],
      },
    },
    {
      allow: {
        "api.example.com": [
          { response: { headers: { "Transfer-Encoding": "chunked" }, statusCode: 403 } },
        ],
      },
    },
    {
      allow: {
        "api.example.com": [
          {
            response: {
              headers: { "X-Reason": "a", "x-reason": "b" },
              statusCode: 403,
            },
          },
        ],
      },
    },
    { allow: { "api.example.com": [{ match: { path: {} }, response: { statusCode: 403 } }] } },
    { allow: { "api.example.com": [{ match: { path: {} }, transform: [] }] } },
    { allow: { "api.example.com": [{ transform: [{ headers: { authorization: 1 } }] }] } },
    { extra: true },
    { subnets: { allow: [1] } },
  ])("rejects malformed policy %#", (policy) => {
    expect(isSandboxNetworkPolicy(policy)).toBe(false);
  });
});
