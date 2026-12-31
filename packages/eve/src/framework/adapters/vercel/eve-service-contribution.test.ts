import { describe, expect, it } from "vitest";

import { assembleEveVercelServices } from "#framework/adapters/vercel/assemble-eve-services.js";
import {
  compileEveVercelService,
  createEveServiceName,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import {
  insertEveServiceRoutes,
  resolveEveServicePrefixByRoot,
} from "#framework/adapters/vercel/vercel-service-config-operations.js";
import { isValidVercelServiceName } from "#framework/adapters/vercel/vercel-service-name.js";
import type { VercelRouteConfig } from "#framework/adapters/vercel/vercel-services-config.js";

describe("resolveEveServicePrefixByRoot", () => {
  it("resolves stable and legacy services by application root", () => {
    expect(
      resolveEveServicePrefixByRoot({
        appRoots: ["/project/agents/support"],
        config: {
          services: {
            eve: { framework: "eve", root: "agents/support", routePrefix: "/support" },
          },
        },
        configRoot: "/project",
      }),
    ).toBe("/support");
    expect(
      resolveEveServicePrefixByRoot({
        appRoots: ["/project/agent"],
        config: {
          experimentalServices: {
            eve: { entrypoint: "agent", framework: "eve", mount: { path: "/agent" } },
          },
        },
        configRoot: "/project",
      }),
    ).toBe("/agent");
  });

  it("ignores malformed legacy service collections", () => {
    expect(
      resolveEveServicePrefixByRoot({
        appRoots: ["/project/agent"],
        config: {
          experimentalServices: null,
          services: {
            eve: { framework: "eve", root: "agent", routePrefix: "/agent" },
            web: { framework: "nextjs" },
          },
        },
        configRoot: "/project",
      }),
    ).toBe("/agent");
  });
});

describe("compileEveVercelService", () => {
  it("runs generated workspace agents headlessly under their public routes", () => {
    expect(
      compileEveVercelService({
        agent: {
          appRoot: "/project/agents/support",
          buildCommand: "eve build",
          devCommand: "eve dev --no-ui",
          name: "support",
          publicRoutePrefix: "/support",
          workspaceMember: true,
        },
        target: { hostOutputDirectory: "/project/.vercel/output", projectRoot: "/project" },
      }).service.devCommand,
    ).toBe(
      "cd '../../../agents/support' && export EVE_PUBLIC_ROUTE_PREFIX='/support' && export EVE_INTERNAL_AGENT_WORKSPACE_MEMBER=1 && eve dev --no-ui",
    );
  });
});

describe("createEveServiceName", () => {
  it("preserves public agent names that are valid service suffixes", () => {
    expect(createEveServiceName("customer-care")).toBe("eve-customer-care");
  });

  it("encodes digit-bearing public names into stable valid service names", () => {
    const serviceName = createEveServiceName("support2");
    expect(serviceName).toBe(createEveServiceName("support2"));
    expect(serviceName).not.toBe(createEveServiceName("support3"));
    expect(serviceName).toMatch(/^eve-support-[a-z]+$/);
    expect(isValidVercelServiceName(serviceName)).toBe(true);
  });

  it("truncates long names while retaining a distinguishing suffix", () => {
    const serviceName = createEveServiceName(`support-${"a".repeat(80)}`);
    expect(serviceName.length).toBeLessThanOrEqual(64);
    expect(isValidVercelServiceName(serviceName)).toBe(true);
  });
});

function matchFirstVercelRoute(
  routes: readonly VercelRouteConfig[],
  pathname: string,
): VercelRouteConfig | undefined {
  return routes.find((route) => route.src !== undefined && new RegExp(route.src).test(pathname));
}

describe("host-level Vercel Services path guard", () => {
  const target = { hostOutputDirectory: "/project/.vercel/output", projectRoot: "/project" };

  it("blocks dot-segment paths with 404 before forwarding to standalone or named eve services", () => {
    const assembled = assembleEveVercelServices({
      agents: [
        {
          agent: {
            appRoot: "/project",
            buildCommand: "eve build",
            publicRoutePrefix: "",
          },
          target,
        },
        {
          agent: {
            appRoot: "/project/agents/billing",
            buildCommand: "eve build",
            name: "billing",
            publicRoutePrefix: "/eve/billing",
            workspaceMember: true,
          },
          target,
        },
      ],
      routes: [{ handle: "filesystem" }],
    });

    for (const unsafe of [
      "/eve/v1/../../.well-known/workflow/v1/flow",
      "/eve/v1/%2e%2e/%2e%2e/.well-known/workflow/v1/flow",
      "/eve/v1/..\\..\\secret",
      "/eve/v1/%00",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
      "/eve/billing/v1/../../.well-known/workflow/v1/flow",
      "/eve/billing/v1/%2e%2e/%2e%2e/secret",
      "/eve/billing/v1/..\\..\\secret",
      "/eve/billing/v1/%00",
      "/eve/billing/v1/.%09./.%09./secret",
    ]) {
      const matched = matchFirstVercelRoute(assembled.routes, unsafe);
      expect(matched, unsafe).toEqual(
        expect.objectContaining({
          headers: { "cache-control": "no-store" },
          status: 404,
        }),
      );
      expect(matched?.destination, unsafe).toBeUndefined();
    }

    for (const [safe, expectedService] of [
      ["/eve/v1/session", "eve"],
      ["/eve/v1/extensions%2Fcrm", "eve"],
      ["/eve/v1/sessions/a..b", "eve"],
      ["/eve/billing/v1/health", "eve-billing"],
      ["/eve/billing/v1/extensions%2Fcrm", "eve-billing"],
      ["/eve/billing", "eve-billing"],
    ] as const) {
      const matched = matchFirstVercelRoute(assembled.routes, safe);
      expect(matched, safe).toEqual(
        expect.objectContaining({
          destination: { service: expectedService, type: "service" },
        }),
      );
    }
  });

  it("replaces existing path block and service routes idempotently", () => {
    const contribution = compileEveVercelService({
      agent: {
        appRoot: "/project",
        buildCommand: "eve build",
        publicRoutePrefix: "",
      },
      target,
    });
    const entry = {
      routePathBlockRoute: contribution.routePathBlockRoute,
      routeSrc: contribution.routeSrc,
      serviceName: contribution.serviceName,
    };

    const firstPass = insertEveServiceRoutes([{ handle: "filesystem" }], [entry]);
    const secondPass = insertEveServiceRoutes(firstPass, [entry]);

    expect(secondPass).toEqual(firstPass);
    expect(secondPass).toHaveLength(3);
  });
});
