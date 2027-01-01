import type { DockerSandboxSession } from "#public/sandbox/docker.js";
import { describe, expect, expectTypeOf, it } from "vitest";

import { DefaultSandbox } from "#sandbox/providers/default.js";
import { DockerSandbox } from "#sandbox/providers/docker.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { VercelSandbox } from "#sandbox/providers/vercel.js";
import type { RuntimeSandboxSession, SandboxSession } from "#shared/sandbox-session.js";

describe("sandbox providers", () => {
  it("exposes image and Dockerfile constructors only for local image providers", () => {
    expect(DockerSandbox.image("example.test/agent@sha256:abc").provider).toBe("docker");
    expect(DockerSandbox.dockerfile().provider).toBe("docker");
    expect("image" in VercelSandbox).toBe(false);
    expect("dockerfile" in VercelSandbox).toBe(false);
  });

  it("rejects SDK-specific options on the default fallback with migration guidance", () => {
    expect(() =>
      DefaultSandbox.environment({
        justBash: {
          // @ts-expect-error SDK customization belongs to the explicit provider.
          experimental: { customCommands: [] },
        },
      }),
    ).toThrow("Use JustBashSandbox.environment({ experimental })");
  });

  it("accepts just-bash escape hatches only under experimental", () => {
    expect(JustBashSandbox.environment({ experimental: { customCommands: [] } }).provider).toBe(
      "just-bash",
    );
    // @ts-expect-error Custom commands follow just-bash's contract, so they are experimental.
    JustBashSandbox.environment({ customCommands: [] });
  });

  it("returns runtime sandboxes from open", () => {
    const environment = DockerSandbox.environment({});
    expectTypeOf(environment.open).returns.toEqualTypeOf<
      Promise<RuntimeSandboxSession<DockerSandboxSession>>
    >();
    const hostEnvironment = HostSandbox.environment();
    expect(hostEnvironment.provider).toBe("host");
    expectTypeOf(hostEnvironment.open).returns.toEqualTypeOf<
      Promise<RuntimeSandboxSession<SandboxSession>>
    >();
  });
});
