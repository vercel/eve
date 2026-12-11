import { describe, expect, it } from "vitest";

import {
  compileEveVercelService,
  createEveServiceName,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import { resolveEveServicePrefixByRoot } from "#framework/adapters/vercel/vercel-service-config-operations.js";
import { isValidVercelServiceName } from "#framework/adapters/vercel/vercel-service-name.js";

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
