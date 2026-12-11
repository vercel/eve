import { describe, expect, it, vi } from "vitest";

import {
  applyEveServiceOverrides,
  EVE_VERCEL_OWNED_SERVICE_KEYS,
  type EveVercelAgentServiceContext,
  type EveVercelAgentServiceOverrides,
} from "#framework/adapters/vercel/eve-service-overrides.js";
import type { VercelServiceConfig } from "#framework/adapters/vercel/vercel-services-config.js";

function generatedService(serviceName: string, routePrefix?: string): VercelServiceConfig {
  const base: VercelServiceConfig = {
    buildCommand: `eve build ${serviceName}`,
    devCommand: `eve dev --no-ui ${serviceName}`,
    framework: "eve",
    outputDirectory: ".vercel/output",
    root: `.eve/vercel-services/${serviceName}`,
    routes: [
      {
        src: "^/eve/v1/(.*)$",
        transforms: [{ args: "/eve/v1/$1", op: "set", type: "request.path" }],
      },
    ],
  };
  return routePrefix === undefined ? base : { ...base, routePrefix };
}

describe("applyEveServiceOverrides", () => {
  it("merges a static service object into a standalone eve service without touching other services", () => {
    const bindings = [{ env: "BACKEND_URL", format: "url", service: "api", type: "service" }];
    const functions = { "**/*.js": { maxDuration: 120 } };
    const web = { framework: "nextjs", root: "apps/web" };
    const api = { entrypoint: "main:app", root: "apps/api" };

    const result = applyEveServiceOverrides({
      agents: [{ serviceName: "eve" }],
      serviceOption: {
        bindings,
        functions,
        maxDuration: 60,
        memory: 2048,
      },
      services: {
        api,
        eve: generatedService("eve"),
        web,
      },
    });

    expect(result.web).toBe(web);
    expect(result.api).toBe(api);
    expect(result.eve).toEqual({
      bindings,
      buildCommand: "eve build eve",
      devCommand: "eve dev --no-ui eve",
      framework: "eve",
      functions,
      maxDuration: 60,
      memory: 2048,
      outputDirectory: ".vercel/output",
      root: ".eve/vercel-services/eve",
      routes: [
        {
          src: "^/eve/v1/(.*)$",
          transforms: [{ args: "/eve/v1/$1", op: "set", type: "request.path" }],
        },
      ],
    });
  });

  it("applies a static service object to every generated workspace agent and strips routePrefix", () => {
    const bindings = [{ env: "BACKEND_URL", format: "url", service: "api", type: "service" }];
    const web = { framework: "nextjs", root: "apps/web" };

    const result = applyEveServiceOverrides({
      agents: [
        { name: "research", serviceName: "eve-research" },
        { name: "support", serviceName: "eve-support" },
      ],
      serviceOption: { bindings, memory: 1024 },
      services: {
        "eve-research": generatedService("eve-research", "/eve/research"),
        "eve-support": generatedService("eve-support", "/eve/support"),
        web,
      },
    });

    expect(result.web).toBe(web);
    expect(result["eve-research"]).toMatchObject({
      bindings,
      framework: "eve",
      memory: 1024,
      root: ".eve/vercel-services/eve-research",
    });
    expect(result["eve-support"]).toMatchObject({
      bindings,
      framework: "eve",
      memory: 1024,
      root: ".eve/vercel-services/eve-support",
    });
    expect(result["eve-research"]).not.toHaveProperty("routePrefix");
    expect(result["eve-support"]).not.toHaveProperty("routePrefix");
  });

  it("invokes a callback only for generated eve services and applies per-agent overrides", () => {
    const seen: EveVercelAgentServiceContext[] = [];
    const callback = vi.fn(
      (agent: EveVercelAgentServiceContext): EveVercelAgentServiceOverrides | undefined => {
        seen.push(agent);
        if (agent.name === "support") {
          return { maxDuration: 300, memory: 3008 };
        }
        return undefined;
      },
    );
    const web = { framework: "nextjs", root: "apps/web" };

    const result = applyEveServiceOverrides({
      agents: [
        { name: "research", serviceName: "eve-research" },
        { name: "support", serviceName: "eve-support" },
      ],
      serviceOption: callback,
      services: {
        "eve-research": generatedService("eve-research", "/eve/research"),
        "eve-support": generatedService("eve-support", "/eve/support"),
        web,
      },
    });

    expect(seen).toEqual([
      { name: "research", serviceName: "eve-research" },
      { name: "support", serviceName: "eve-support" },
    ]);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(result.web).toBe(web);
    expect(result["eve-research"]).not.toHaveProperty("memory");
    expect(result["eve-research"]).not.toHaveProperty("routePrefix");
    expect(result["eve-support"]).toMatchObject({
      framework: "eve",
      maxDuration: 300,
      memory: 3008,
    });
  });

  it("passes an omitted name to the callback for a standalone agent", () => {
    const callback = vi.fn((agent: EveVercelAgentServiceContext) => {
      expect(agent).toEqual({ serviceName: "eve" });
      expect(agent.name).toBeUndefined();
      return { memory: 2048 };
    });

    const result = applyEveServiceOverrides({
      agents: [{ serviceName: "eve" }],
      serviceOption: callback,
      services: { eve: generatedService("eve") },
    });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(result.eve).toMatchObject({ framework: "eve", memory: 2048 });
  });

  it.each(EVE_VERCEL_OWNED_SERVICE_KEYS)(
    "refuses setting withEve-owned key %s in object and callback overrides",
    (ownedKey) => {
      const badOverride = { [ownedKey]: "custom-value" } as never;

      expect(() =>
        applyEveServiceOverrides({
          agents: [{ serviceName: "eve" }],
          serviceOption: badOverride,
          services: { eve: generatedService("eve") },
        }),
      ).toThrow(
        `withEve options.service cannot set ${JSON.stringify(ownedKey)} on generated eve service "eve"; withEve owns this field.`,
      );

      expect(() =>
        applyEveServiceOverrides({
          agents: [{ name: "support", serviceName: "eve-support" }],
          serviceOption: () => badOverride,
          services: { "eve-support": generatedService("eve-support", "/eve/support") },
        }),
      ).toThrow(
        `withEve options.service cannot set ${JSON.stringify(ownedKey)} on generated eve service "eve-support"; withEve owns this field.`,
      );
    },
  );

  it("ignores undefined-valued keys without overwriting generated fields", () => {
    const result = applyEveServiceOverrides({
      agents: [{ serviceName: "eve" }],
      serviceOption: {
        bindings: undefined,
        framework: undefined,
        memory: 1024,
      } as never,
      services: { eve: generatedService("eve") },
    });

    expect(result.eve).toMatchObject({
      framework: "eve",
      memory: 1024,
    });
    expect(Object.hasOwn(result.eve!, "bindings")).toBe(false);
  });

  it.each([null, [], "invalid", 42])(
    "rejects non-plain-object override value %p",
    (invalidValue) => {
      expect(() =>
        applyEveServiceOverrides({
          agents: [{ serviceName: "eve" }],
          serviceOption: invalidValue as never,
          services: { eve: generatedService("eve") },
        }),
      ).toThrow("withEve options.service must be a plain object or function.");

      expect(() =>
        applyEveServiceOverrides({
          agents: [{ name: "support", serviceName: "eve-support" }],
          serviceOption: () => invalidValue as never,
          services: { "eve-support": generatedService("eve-support", "/eve/support") },
        }),
      ).toThrow(
        'withEve options.service callback must return a plain object or undefined for generated eve service "eve-support".',
      );
    },
  );
});
