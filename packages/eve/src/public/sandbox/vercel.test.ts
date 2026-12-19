import { describe, expect, expectTypeOf, it } from "vitest";
import type { Drive } from "#compiled/@vercel/sandbox/index.js";
import type { SessionContext } from "#context/session-context.js";
import type { RuntimeSandboxSession } from "#definitions/authoring/sandbox.js";
import {
  VercelSandbox,
  type VercelSandboxMount,
  type VercelSandboxSession,
} from "#public/sandbox/vercel.js";
describe("VercelSandbox", () => {
  it("creates environments", () => {
    const environment = VercelSandbox.environment({
      networkId: "icfg_1234567890",
      prepare: async (sandbox) => {
        expectTypeOf(sandbox).toExtend<VercelSandboxSession>();
      },
      resources: { vcpus: 4 },
    });
    expect(environment.provider).toBe("vercel");
    expectTypeOf(environment.open).toBeFunction();
    const open = () =>
      environment.open({
        networkId: "icfg_1234567890",
        networkPolicy: "deny-all",
      });
    expectTypeOf(open).toBeFunction();
  });

  it("accepts the Sandbox SDK's Drive and its snapshot reference as mounts", () => {
    expectTypeOf<Drive>().toExtend<VercelSandboxMount>();
    expectTypeOf<ReturnType<Drive["snapshot"]>>().toExtend<VercelSandboxMount>();
  });

  it("preserves its session capabilities through getSandbox", () => {
    const environment = VercelSandbox.environment({});
    const assertTypes = (ctx: SessionContext) => {
      expectTypeOf(ctx.getSandbox(environment)).toEqualTypeOf<
        Promise<RuntimeSandboxSession<VercelSandboxSession>>
      >();
    };

    expectTypeOf(assertTypes).toBeFunction();
  });
});
