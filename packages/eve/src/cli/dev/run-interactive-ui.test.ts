import { describe, expect, it, vi } from "vitest";

import type { EveProjectContext } from "#internal/project-context.js";

const { findEveProjectContext } = vi.hoisted(() => ({
  findEveProjectContext: vi.fn<() => Promise<EveProjectContext | undefined>>(),
}));

vi.mock("#internal/project-context.js", () => ({ findEveProjectContext }));
vi.mock("#services/dev-client/runtime-artifacts.js", () => ({
  resumeDevelopmentRuntimeArtifacts: vi.fn(),
  suspendDevelopmentRuntimeArtifacts: vi.fn(),
}));

import { runInteractiveDevelopmentUi } from "./run-interactive-ui.js";

describe("runInteractiveDevelopmentUi", () => {
  it("preserves the selected workspace member when the server owns the workspace root", async () => {
    const memberRoot = "/workspace/agents/bar";
    findEveProjectContext.mockResolvedValue({
      environmentRoot: "/workspace",
      kind: "workspace-member",
      member: { appRoot: memberRoot, name: "bar" },
      workspace: {
        root: "/workspace",
        members: [{ appRoot: memberRoot, name: "bar" }],
      },
    });
    const runDevelopmentTui = vi.fn(async () => {});

    await runInteractiveDevelopmentUi({
      applicationRoot: memberRoot,
      options: {},
      runDevelopmentTui,
      server: { appRoot: "/workspace", serverUrl: "http://localhost:2000" },
    });

    expect(findEveProjectContext).toHaveBeenCalledWith(memberRoot);
    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          agentRoot: memberRoot,
          kind: "local",
          serverUrl: "http://localhost:2000",
          workspaceRoot: "/workspace",
        },
      }),
    );
  });

  it("forwards server.ready as serverReady alongside createSession and readAgentInfo", async () => {
    findEveProjectContext.mockResolvedValue(undefined);
    const runDevelopmentTui = vi.fn(async () => {});
    const createSession = vi.fn();
    const readAgentInfo = vi.fn();
    const ready = Promise.resolve();

    await runInteractiveDevelopmentUi({
      applicationRoot: "/workspace/app",
      options: {},
      runDevelopmentTui,
      server: {
        appRoot: "/workspace/app",
        createSession,
        readAgentInfo,
        ready,
        serverUrl: "http://127.0.0.1:2000",
      },
    });

    expect(runDevelopmentTui).toHaveBeenCalledWith(
      expect.objectContaining({
        createSession,
        readAgentInfo,
        serverReady: ready,
      }),
    );
  });
});
