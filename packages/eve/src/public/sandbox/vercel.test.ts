import { describe, expect, expectTypeOf, it } from "vitest";
import type { Drive } from "@vercel/sandbox";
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
      prepare: async (sandbox) => {
        expectTypeOf(sandbox).toExtend<VercelSandboxSession>();
      },
      resources: { vcpus: 4 },
    });
    expect(environment.provider).toBe("vercel");
    expectTypeOf(environment.open).toBeFunction();
  });

  it("accepts the Sandbox SDK's Drive and its snapshot reference as mounts", () => {
    const ephemeralSnapshot = (drive: Drive) => drive.snapshot();
    expectTypeOf<Drive>().toExtend<VercelSandboxMount>();
    expectTypeOf<ReturnType<typeof ephemeralSnapshot>>().toExtend<VercelSandboxMount>();
    expectTypeOf<Awaited<ReturnType<Drive["snapshot"]>>>().toExtend<VercelSandboxMount>();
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
