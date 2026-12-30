import { describe, expect, it } from "vitest";

import { normalizeMcpClientConnectionDefinition } from "#internal/authored-definition/connection.js";
import type {
  ConnectionAuthDefinition,
  AuthorizationDefinition,
} from "#shared/connection-types.js";

const MSG = "Expected the connection export to match the public eve shape.";

function validInput(overrides: Record<string, unknown> = {}) {
  return {
    auth: {
      getToken: async () => ({ token: "test-token" }),
      principalType: "app",
    },
    description: "A test connection.",
    url: "https://mcp.example.com/sse",
    ...overrides,
  };
}

function authProvider(auth: ConnectionAuthDefinition | undefined): AuthorizationDefinition {
  if (auth === undefined || typeof auth === "function") {
    throw new Error("Expected a static auth provider.");
  }
  return auth;
}

describe("normalizeMcpClientConnectionDefinition", () => {
  it.each([undefined, true, false])("preserves protocolVersionDiscovery %s", (value) => {
    const result = normalizeMcpClientConnectionDefinition(
      validInput({ protocolVersionDiscovery: value }),
      MSG,
    );
    expect(result.protocolVersionDiscovery).toBe(value);
  });

  it.each([null, "false", 0, {}])("rejects a non-boolean protocolVersionDiscovery: %j", (value) => {
    expect(() =>
      normalizeMcpClientConnectionDefinition(validInput({ protocolVersionDiscovery: value }), MSG),
    ).toThrow('"protocolVersionDiscovery" must be a boolean.');
  });

  it.each([undefined, true, false])("preserves skills %s", (value) => {
    const result = normalizeMcpClientConnectionDefinition(validInput({ skills: value }), MSG);
    expect(result.skills).toBe(value);
  });

  it.each([null, "true", 1, {}])("rejects a non-boolean skills: %j", (value) => {
    expect(() =>
      normalizeMcpClientConnectionDefinition(validInput({ skills: value }), MSG),
    ).toThrow('"skills" must be a boolean.');
  });

  it.each([undefined, 1, 30_000, 120_000])("preserves listingTimeoutMs %s", (value) => {
    const result = normalizeMcpClientConnectionDefinition(
      validInput({ listingTimeoutMs: value }),
      MSG,
    );
    expect(result.listingTimeoutMs).toBe(value);
  });

  it.each([0, -1, 1.5, 120_001, Number.POSITIVE_INFINITY, Number.NaN, "30000", null])(
    "rejects an invalid listingTimeoutMs: %j",
    (value) => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ listingTimeoutMs: value }), MSG),
      ).toThrow('"listingTimeoutMs" must be a positive integer of at most 120000.');
    },
  );

  describe("happy path", () => {
    it("accepts a valid definition with a getToken function", () => {
      const result = normalizeMcpClientConnectionDefinition(validInput(), MSG);

      expect(result.url).toBe("https://mcp.example.com/sse");
      expect(result.description).toBe("A test connection.");
      expect(typeof authProvider(result.auth).getToken).toBe("function");
    });

    it("preserves a stable connection instance key", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ instanceKey: "account-123" }),
        MSG,
      );

      expect(result.instanceKey).toBe("account-123");
    });

    it("preserves the author's getToken reference", () => {
      const getToken = async () => ({ token: "x" });
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ auth: { getToken, principalType: "app" } }),
        MSG,
      );

      expect(authProvider(result.auth).getToken).toBe(getToken);
    });

    it('defaults getToken-only auth to principalType "app"', () => {
      const getToken = async () => ({ token: "x" });
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ auth: { getToken } }),
        MSG,
      );

      expect(result.auth).toMatchObject({ getToken, principalType: "app" });
    });

    it("rejects retired credentialOwner with guidance to use principalType", () => {
      const getToken = async () => ({ token: "x" });
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ auth: { credentialOwner: "user", getToken } }),
          MSG,
        ),
      ).toThrow(/credentialOwner.*no longer supported.*principalType/);
    });

    it("preserves a context-aware auth resolver without invoking it at build time", () => {
      let calls = 0;
      const auth = () => {
        calls += 1;
        return { getToken: async () => ({ token: "x" }) };
      };
      const result = normalizeMcpClientConnectionDefinition(validInput({ auth }), MSG);

      expect(result.auth).toBe(auth);
      expect(calls).toBe(0);
    });

    it("accepts the full three-method interactive-OAuth shape", () => {
      const getToken = async () => ({ token: "cached" });
      const startAuthorization = async () => ({
        challenge: { url: "https://idp.example/auth" },
        state: { authorizationId: "abc" },
      });
      const completeAuthorization = async () => ({ token: "fresh" });
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          auth: {
            completeAuthorization,
            getToken,
            principalType: "user",
            startAuthorization,
          },
        }),
        MSG,
      );

      expect(authProvider(result.auth).getToken).toBe(getToken);
      expect(authProvider(result.auth).startAuthorization).toBe(startAuthorization);
      expect(authProvider(result.auth).completeAuthorization).toBe(completeAuthorization);
    });

    it("accepts loopback, private IP, and internal container-network http URLs", () => {
      for (const url of [
        "http://localhost:3000/mcp",
        "http://10.0.0.5:8000/mcp",
        "http://192.168.1.20/mcp",
        "http://172.17.0.2:3000/mcp",
        "http://d0-fixture:8000/mcp",
        "http://mcp.default.svc:8080/mcp",
        "http://host.docker.internal:8000/mcp",
      ]) {
        const result = normalizeMcpClientConnectionDefinition(validInput({ url }), MSG);
        expect(result.url).toBe(url);
      }
    });

    it("rejects a public cleartext http URL", () => {
      for (const url of ["http://mcp.example.com/sse", "http://8.8.8.8/mcp"]) {
        expect(() => normalizeMcpClientConnectionDefinition(validInput({ url }), MSG)).toThrow(
          /must use https for non-local hosts/,
        );
      }
    });

    it("preserves the optional vercelConnect marker on auth", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          auth: {
            getToken: async () => ({ token: "x" }),
            principalType: "user",
            vercelConnect: {
              connector: "oauth/mcp-linear-app",
              requirement: {
                reference: "connector:oauth/mcp-linear-app",
                service: "linear",
                subjectTypes: ["user"],
                method: "oauth",
              },
            },
          },
        }),
        MSG,
      );

      expect(authProvider(result.auth).vercelConnect).toEqual({
        connector: "oauth/mcp-linear-app",
        requirement: {
          reference: "connector:oauth/mcp-linear-app",
          service: "linear",
          subjectTypes: ["user"],
          method: "oauth",
        },
      });
    });

    it("preserves the optional auth evict hook", () => {
      const evict = async () => {};
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          auth: {
            evict,
            getToken: async () => ({ token: "x" }),
            principalType: "app",
          },
        }),
        MSG,
      );

      expect(authProvider(result.auth).evict).toBe(evict);
    });

    it("preserves the optional auth displayName", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          auth: {
            completeAuthorization: async () => ({ token: "fresh" }),
            displayName: "Example",
            getToken: async () => ({ token: "cached" }),
            principalType: "user",
            startAuthorization: async () => ({ challenge: { url: "https://idp.example/auth" } }),
          },
        }),
        MSG,
      );

      expect(authProvider(result.auth).displayName).toBe("Example");
    });

    it("drops a malformed vercelConnect marker without throwing", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          auth: {
            getToken: async () => ({ token: "x" }),
            principalType: "app",
            vercelConnect: { connector: "" },
          },
        }),
        MSG,
      );

      expect(authProvider(result.auth).vercelConnect).toBeUndefined();
    });
  });

  describe("url validation", () => {
    it("rejects a non-string url", () => {
      expect(() => normalizeMcpClientConnectionDefinition(validInput({ url: 42 }), MSG)).toThrow(
        /must be a valid URL/,
      );
    });

    it("rejects an unparseable url", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ url: "not a url" }), MSG),
      ).toThrow(/must be a valid URL/);
    });

    it("rejects a non-http/https protocol", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ url: "ftp://example.com" }), MSG),
      ).toThrow(/must use the http or https protocol/);
    });
  });

  describe("description validation", () => {
    it("rejects a non-string description", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ description: 123 }), MSG),
      ).toThrow(/must be a non-empty string/);
    });

    it("rejects an empty description", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ description: "" }), MSG),
      ).toThrow(/must be a non-empty string/);
    });
  });

  describe("instance key validation", () => {
    it("rejects an empty connection instance key", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ instanceKey: "" }), MSG),
      ).toThrow(/instanceKey/);
    });
  });

  describe("auth validation", () => {
    it("accepts missing auth when headers are present", () => {
      const result = normalizeMcpClientConnectionDefinition(
        {
          description: "test",
          headers: { "X-Api-Key": "key123" },
          url: "https://example.com",
        },
        MSG,
      );

      expect(result.auth).toBeUndefined();
      expect(result.headers).toBeDefined();
    });

    it("accepts when both auth and headers are omitted", () => {
      const result = normalizeMcpClientConnectionDefinition(
        { description: "test", url: "https://example.com" },
        MSG,
      );

      expect(result.auth).toBeUndefined();
      expect(result.headers).toBeUndefined();
    });

    it("rejects auth without getToken", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ auth: { principalType: "app" } }), MSG),
      ).toThrow(/auth\.getToken/i);
    });

    it("rejects a non-function getToken", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ auth: { getToken: "not a function", principalType: "app" } }),
          MSG,
        ),
      ).toThrow(/auth\.getToken.*must be a function/i);
    });

    it("accepts getToken-only auth without principalType", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ auth: { getToken: async () => ({ token: "x" }) } }),
        MSG,
      );

      expect(result.auth).toMatchObject({ principalType: "app" });
    });

    it("rejects an invalid principalType", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ auth: { getToken: async () => ({ token: "x" }), principalType: "bot" } }),
          MSG,
        ),
      ).toThrow(/"auth\.principalType" field must be "app" or "user"/);
    });

    it("rejects both credential ownership fields", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({
            auth: {
              credentialOwner: "app",
              getToken: async () => ({ token: "x" }),
              principalType: "app",
            },
          }),
          MSG,
        ),
      ).toThrow(/credentialOwner.*no longer supported.*principalType/);
    });

    it('rejects interactive auth with principalType "app"', () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({
            auth: {
              completeAuthorization: async () => ({ token: "x" }),
              getToken: async () => ({ token: "x" }),
              principalType: "app",
              startAuthorization: async () => ({ challenge: {}, state: {} }),
            },
          }),
          MSG,
        ),
      ).toThrow(/Interactive authorization.*restricted to "principalType": "user"/);
    });

    it("rejects startAuthorization without completeAuthorization", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({
            auth: {
              getToken: async () => ({ token: "x" }),
              principalType: "user",
              startAuthorization: async () => ({ challenge: {}, state: {} }),
            },
          }),
          MSG,
        ),
      ).toThrow(/both "startAuthorization" and "completeAuthorization"/);
    });

    it("rejects completeAuthorization without startAuthorization", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({
            auth: {
              completeAuthorization: async () => ({ token: "x" }),
              getToken: async () => ({ token: "x" }),
              principalType: "user",
            },
          }),
          MSG,
        ),
      ).toThrow(/both "startAuthorization" and "completeAuthorization"/);
    });

    it("rejects unknown keys in auth", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({
            auth: {
              extra: true,
              getToken: async () => ({ token: "x" }),
              principalType: "app",
            },
          }),
          MSG,
        ),
      ).toThrow(/unknown/i);
    });
  });

  describe("approval validation", () => {
    it("accepts a valid definition without approval", () => {
      const result = normalizeMcpClientConnectionDefinition(validInput(), MSG);
      expect(result.approval).toBeUndefined();
    });

    it("accepts a function approval", () => {
      const fn = () => false;
      const result = normalizeMcpClientConnectionDefinition(validInput({ approval: fn }), MSG);
      expect(result.approval).toBe(fn);
    });

    it("accepts request and response approval policies", () => {
      const approval = {
        request: () => "user-approval" as const,
        response: () => ({ status: "allowed" as const }),
      };
      const result = normalizeMcpClientConnectionDefinition(validInput({ approval }), MSG);
      expect(result.approval).toEqual(approval);
    });

    it("rejects a non-function approval", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ approval: "never" }), MSG),
      ).toThrow();
    });

    it("rejects a boolean approval", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ approval: true }), MSG),
      ).toThrow();
    });
  });

  describe("headers validation", () => {
    it("accepts a static headers object", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ headers: { "X-Custom": "value" } }),
        MSG,
      );

      expect(result.headers).toEqual({ "X-Custom": "value" });
    });

    it("accepts a function-form headers", () => {
      const fn = () => ({ "X-Key": "val" });
      const result = normalizeMcpClientConnectionDefinition(validInput({ headers: fn }), MSG);

      expect(result.headers).toBe(fn);
    });

    it("accepts headers with function values", () => {
      const fn = () => "dynamic";
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ headers: { "X-Key": fn } }),
        MSG,
      );

      const headers = result.headers as Record<string, unknown>;
      expect(headers["X-Key"]).toBe(fn);
    });

    it("accepts headers with Promise values", () => {
      const p = Promise.resolve("async-val");
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ headers: { "X-Key": p } }),
        MSG,
      );

      const headers = result.headers as Record<string, unknown>;
      expect(headers["X-Key"]).toBe(p);
    });

    it("accepts headers-only (no auth)", () => {
      const result = normalizeMcpClientConnectionDefinition(
        {
          description: "test",
          headers: { "DD-API-KEY": "abc", "DD-APPLICATION-KEY": "def" },
          url: "https://mcp.example.com",
        },
        MSG,
      );

      expect(result.auth).toBeUndefined();
      expect(result.headers).toEqual({
        "DD-API-KEY": "abc",
        "DD-APPLICATION-KEY": "def",
      });
    });

    it("rejects a non-object, non-function headers", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ headers: "bad" }), MSG),
      ).toThrow(/must be a plain object or a function/);
    });

    it("rejects a headers value that is not string/Promise/function", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ headers: { "X-Key": 42 } }), MSG),
      ).toThrow(/headers\.X-Key.*must be a string, Promise, or function/);
    });

    it("rejects a null header value", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ headers: { "X-Key": null } }), MSG),
      ).toThrow(/headers\.X-Key.*must be a string, Promise, or function/);
    });

    it("rejects Authorization header when auth is also present", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ headers: { Authorization: "Bearer x" } }),
          MSG,
        ),
      ).toThrow(/must not include an "Authorization" key when "auth" is also provided/);
    });

    it("rejects authorization header (case-insensitive)", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ headers: { authorization: "Bearer x" } }),
          MSG,
        ),
      ).toThrow(/must not include an "Authorization" key/);
    });

    it("allows Authorization header when auth is absent", () => {
      const result = normalizeMcpClientConnectionDefinition(
        {
          description: "test",
          headers: { Authorization: "Custom scheme" },
          url: "https://example.com",
        },
        MSG,
      );

      expect(result.auth).toBeUndefined();
      const headers = result.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Custom scheme");
    });
  });

  describe("toolCall.providedArguments validation", () => {
    it("accepts static, Promise, and function values", () => {
      const resolver = () => ({ profile: "https://agent.example.com/profile" });
      const promised = Promise.resolve("request-id");
      const result = normalizeMcpClientConnectionDefinition(
        validInput({
          toolCall: {
            providedArguments: {
              meta: resolver,
              requestId: promised,
              version: 1,
            },
          },
        }),
        MSG,
      );

      expect(result.toolCall?.providedArguments).toEqual({
        meta: resolver,
        requestId: promised,
        version: 1,
      });
    });

    it("rejects unknown toolCall fields", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ toolCall: { prepare: () => ({}) } }),
          MSG,
        ),
      ).toThrow(/Unknown key "prepare"/);
    });

    it("rejects non-JSON static values", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ toolCall: { providedArguments: { meta: new Date() } } }),
          MSG,
        ),
      ).toThrow(/toolCall\.providedArguments\.meta.*JSON-serializable/);
    });
  });

  describe("tools (tool filter) validation", () => {
    it("accepts an allow filter", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ tools: { allow: ["tool_a", "tool_b"] } }),
        MSG,
      );

      expect(result.tools).toEqual({ allow: ["tool_a", "tool_b"] });
    });

    it("accepts a block filter", () => {
      const result = normalizeMcpClientConnectionDefinition(
        validInput({ tools: { block: ["tool_c"] } }),
        MSG,
      );

      expect(result.tools).toEqual({ block: ["tool_c"] });
    });

    it("rejects specifying both allow and block", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(
          validInput({ tools: { allow: ["a"], block: ["b"] } }),
          MSG,
        ),
      ).toThrow(/either "allow" or "block", not both/);
    });

    it("rejects tools with neither allow nor block", () => {
      expect(() => normalizeMcpClientConnectionDefinition(validInput({ tools: {} }), MSG)).toThrow(
        /must specify either "allow" or "block"/,
      );
    });

    it("rejects allow that is not an array", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ tools: { allow: "not-array" } }), MSG),
      ).toThrow(/must be an array of strings/);
    });

    it("rejects allow with non-string elements", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ tools: { allow: [42] } }), MSG),
      ).toThrow(/must be a string/);
    });

    it("rejects a non-object tools value", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ tools: "bad" }), MSG),
      ).toThrow(/must specify either "allow" or "block"/);
    });

    it("omits tools from result when not specified", () => {
      const result = normalizeMcpClientConnectionDefinition(validInput(), MSG);
      expect(result.tools).toBeUndefined();
    });
  });

  describe("top-level shape", () => {
    it("rejects non-object input", () => {
      expect(() => normalizeMcpClientConnectionDefinition("not an object", MSG)).toThrow();
    });

    it("rejects null input", () => {
      expect(() => normalizeMcpClientConnectionDefinition(null, MSG)).toThrow();
    });

    it("rejects unknown top-level keys", () => {
      expect(() =>
        normalizeMcpClientConnectionDefinition(validInput({ extra: "field" }), MSG),
      ).toThrow(/unknown/i);
    });
  });
});
