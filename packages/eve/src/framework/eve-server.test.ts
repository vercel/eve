import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveHostProductionOrigin } from "./production-origin.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const ENV_CONFIG = {
  originEnv: "EVE_TEST_PRODUCTION_ORIGIN",
  portEnv: "EVE_TEST_PRODUCTION_PORT",
};

describe("resolveHostProductionOrigin", () => {
  it("defaults to the local production port", () => {
    expect(resolveHostProductionOrigin(ENV_CONFIG)).toEqual({
      kind: "local",
      origin: "http://127.0.0.1:4274",
    });
  });

  it("offsets the local port per workspace member", () => {
    expect(resolveHostProductionOrigin({ ...ENV_CONFIG, portOffset: 1 })).toEqual({
      kind: "local",
      origin: "http://127.0.0.1:4275",
    });
  });

  it("defaults to the local production port for a blank value", () => {
    vi.stubEnv(ENV_CONFIG.portEnv, "   ");
    expect(resolveHostProductionOrigin(ENV_CONFIG)).toEqual({
      kind: "local",
      origin: "http://127.0.0.1:4274",
    });
  });

  it("reads a configured port and applies portOffset", () => {
    vi.stubEnv(ENV_CONFIG.portEnv, "5000");
    expect(resolveHostProductionOrigin({ ...ENV_CONFIG, portOffset: 2 })).toEqual({
      kind: "local",
      origin: "http://127.0.0.1:5002",
    });
  });

  it("rejects a port that is not an integer in range", () => {
    vi.stubEnv(ENV_CONFIG.portEnv, "5000.5");
    expect(() => resolveHostProductionOrigin(ENV_CONFIG)).toThrow(
      `${ENV_CONFIG.portEnv} must be an integer between 1 and 65535.`,
    );

    vi.stubEnv(ENV_CONFIG.portEnv, "0");
    expect(() => resolveHostProductionOrigin(ENV_CONFIG)).toThrow(
      `${ENV_CONFIG.portEnv} must be an integer between 1 and 65535.`,
    );

    vi.stubEnv(ENV_CONFIG.portEnv, "70000");
    expect(() => resolveHostProductionOrigin(ENV_CONFIG)).toThrow(
      `${ENV_CONFIG.portEnv} must be an integer between 1 and 65535.`,
    );
  });

  it("rejects a port that the agent count pushes past 65535", () => {
    vi.stubEnv(ENV_CONFIG.portEnv, "65535");
    expect(() => resolveHostProductionOrigin({ ...ENV_CONFIG, portOffset: 1 })).toThrow(
      `${ENV_CONFIG.portEnv} plus the eve agent count exceeds 65535.`,
    );
  });

  it("prefers an origin override reduced to its origin", () => {
    vi.stubEnv(ENV_CONFIG.originEnv, "  https://agent.example.com/root  ");
    vi.stubEnv(ENV_CONFIG.portEnv, "5000");
    expect(resolveHostProductionOrigin(ENV_CONFIG)).toEqual({
      kind: "configured",
      origin: "https://agent.example.com",
    });
  });

  it("rejects an invalid origin override", () => {
    vi.stubEnv(ENV_CONFIG.originEnv, "not a url");
    expect(() => resolveHostProductionOrigin(ENV_CONFIG)).toThrow();
  });
});
