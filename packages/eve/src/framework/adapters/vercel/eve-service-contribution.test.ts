import { describe, expect, it } from "vitest";

import {
  compileEveVercelService,
  createEveServiceName,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import { resolveEveServiceByRoot } from "#framework/adapters/vercel/vercel-service-config-operations.js";
import { isValidVercelServiceName } from "#framework/adapters/vercel/vercel-service-name.js";

describe("resolveEveServiceByRoot", () => {
  it("resolves stable and legacy services by application root", () => {
    expect(
      resolveEveServiceByRoot({
        appRoots: ["/project/agents/support"],
        config: {
          services: {
            eve: { framework: "eve", root: "agents/support", routePrefix: "/support" },
          },
        },
        configRoot: "/project",
      }),
    ).toEqual({ prefix: "/support", namedMount: false });
    expect(
      resolveEveServiceByRoot({
        appRoots: ["/project/agent"],
        config: {
          experimentalServices: {
            eve: { entrypoint: "agent", framework: "eve", mount: { path: "/agent" } },
          },
        },
        configRoot: "/project",
      }),
    ).toEqual({ prefix: "/agent", namedMount: false });
  });

  it("keeps a lone named service and multiple eve services isolated", () => {
    const sales = { framework: "eve", root: "sales", mount: "/sales" };
    const cases: Record<string, typeof sales>[] = [
      { "eve-sales": sales },
      { sales, support: { framework: "eve", root: "support", mount: "/support" } },
    ];
    for (const services of cases) {
      expect(
        resolveEveServiceByRoot({
          appRoots: ["/project/sales"],
          config: { services },
          configRoot: "/project",
        }),
      ).toEqual({ prefix: "/sales", namedMount: true });
    }
  });

  it("ignores malformed legacy service collections", () => {
    expect(
      resolveEveServiceByRoot({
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
    ).toEqual({ prefix: "/agent", namedMount: false });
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
