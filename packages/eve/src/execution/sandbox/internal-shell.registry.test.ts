import { describe, expect, it, vi } from "vitest";

import type { SandboxConnection } from "#sandbox/provider.js";

// `eve dev` bundles authored `agent/sandbox.ts` (and the eve runtime it imports) into the Nitro
// dev build, while template prep runs from the installed package. A provider registering fast
// paths on one module copy must be visible to the other, or HostSandbox loses its skills root.
// See https://github.com/vercel/eve/issues/6971.
describe("internal-shell fast paths across module instances (#6971)", () => {
  it.fails("connection fast paths registered by one module copy are visible to another", async () => {
    vi.resetModules();
    const provider = await import("#execution/sandbox/internal-shell.js");
    const connection = {} as SandboxConnection<object>;
    provider.withConnectionFastPaths(connection, { skillsRoot: "/skills" });

    vi.resetModules();
    const runtime = await import("#execution/sandbox/internal-shell.js");

    expect(runtime.getConnectionFastPaths(connection)?.skillsRoot).toBe("/skills");
  });

  it.fails("session fast paths registered by one module copy are visible to another", async () => {
    vi.resetModules();
    const provider = await import("#execution/sandbox/internal-shell.js");
    const session = {};
    provider.withSessionFastPaths(session, { skillsRoot: "/skills" });

    vi.resetModules();
    const runtime = await import("#execution/sandbox/internal-shell.js");

    expect(runtime.getSessionSkillsRoot(session)).toBe("/skills");
  });
});
