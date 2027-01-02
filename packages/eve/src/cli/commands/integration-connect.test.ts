import { afterEach, describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { HumanActionRequiredError } from "#setup/human-action.js";
import { WizardCancelledError } from "#setup/step.js";

import { runIntegrationConnect, runIntegrationConnectCommand } from "./integration-connect.js";

const { isEveProject } = vi.hoisted(() => ({ isEveProject: vi.fn(async () => true) }));

vi.mock("#setup/scaffold/create/project-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#setup/scaffold/create/project-meta.js")>()),
  isEveProject,
}));

const PROJECT = { orgId: "team_1", projectId: "prj_1" };

function dependencies(overrides: Record<string, unknown> = {}) {
  const fake = createFakePrompter();
  return {
    createPrompter: () => fake.prompter,
    ensureVercelProject: vi.fn(async () => PROJECT),
    readProjectLink: vi.fn(async () => PROJECT),
    requireAuth: vi.fn(async () => {}),
    setupConnectionConnector: vi.fn(async () => ({
      kind: "existing" as const,
      connectorUid: "linear/real",
    })),
    cleanupCreatedConnectionConnector: vi.fn(async () => {}),
    updateConnectionConnectorUid: vi.fn(async () => ({ patched: true })),
    ...overrides,
  };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("runIntegrationConnect", () => {
  it("provisions and patches an installed connection", async () => {
    const deps = dependencies();
    await runIntegrationConnect({
      appRoot: "/project",
      slug: "linear",
      service: "mcp.linear.app",
      dependencies: deps,
    });

    expect(deps.setupConnectionConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "linear",
        service: "mcp.linear.app",
        canonicalConnectorName: "linear",
        project: PROJECT,
      }),
    );
    expect(deps.updateConnectionConnectorUid).toHaveBeenCalledWith(
      "/project/agent/connections/linear.ts",
      "linear/real",
    );
  });

  it("passes connector creation options to setup", async () => {
    const deps = dependencies();

    await runIntegrationConnect({
      appRoot: "/project",
      slug: "agentcard",
      service: "mcp.agentcard.sh/mcp",
      options: {
        creationType: "agentcard",
        connectionMethod: "mcp",
        credentials: "oauth",
        principalType: "app",
      },
      dependencies: deps,
    });

    expect(deps.setupConnectionConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        creationType: "agentcard",
        connectionMethod: "mcp",
        credentials: "oauth",
        principalType: "app",
      }),
    );
  });

  it("links an unlinked project before connector setup", async () => {
    const deps = dependencies({ readProjectLink: vi.fn(async () => undefined) });

    await runIntegrationConnect({
      appRoot: "/project",
      slug: "linear",
      service: "mcp.linear.app",
      dependencies: deps,
    });

    expect(deps.ensureVercelProject).toHaveBeenCalledWith(
      expect.objectContaining({ appRoot: "/project" }),
    );
  });

  it("requires a linked project without starting interactive resolution", async () => {
    const deps = dependencies({ readProjectLink: vi.fn(async () => undefined) });

    await expect(
      runIntegrationConnect({
        appRoot: "/project",
        slug: "linear",
        service: "mcp.linear.app",
        options: { nonInteractive: true },
        dependencies: deps,
      }),
    ).rejects.toMatchObject({
      prerequisite: expect.objectContaining({ code: "vercel-project-link", command: "eve link" }),
    });
    expect(deps.ensureVercelProject).not.toHaveBeenCalled();
    expect(deps.setupConnectionConnector).not.toHaveBeenCalled();
  });

  it("keeps a cancelled project link as a clean setup cancellation", async () => {
    const deps = dependencies({
      readProjectLink: vi.fn(async () => undefined),
      ensureVercelProject: vi.fn(async () => {
        throw new WizardCancelledError();
      }),
    });

    await expect(
      runIntegrationConnect({
        appRoot: "/project",
        slug: "linear",
        service: "mcp.linear.app",
        dependencies: deps,
      }),
    ).resolves.toBeUndefined();
    expect(deps.setupConnectionConnector).not.toHaveBeenCalled();
  });

  it("emits a structured linked-project prerequisite non-interactively", async () => {
    const output = {
      errors: [] as string[],
      log: vi.fn(),
      error: vi.fn((message) => output.errors.push(message)),
    };
    const deps = dependencies({ readProjectLink: vi.fn(async () => undefined) });

    await runIntegrationConnectCommand(
      output,
      "/project",
      "linear",
      "mcp.linear.app",
      undefined,
      { nonInteractive: true },
      deps,
    );

    expect(JSON.parse(output.errors[0]!)).toMatchObject({
      type: "blocked",
      status: "prerequisite_required",
      prerequisite: { code: "vercel-project-link", command: "eve link" },
    });
    expect(process.exitCode).toBe(2);
  });

  it("reports a logged-out CLI on a linked project as a vercel login prerequisite", async () => {
    const output = {
      errors: [] as string[],
      log: vi.fn(),
      error: vi.fn((message) => output.errors.push(message)),
    };
    const deps = dependencies({
      requireAuth: vi.fn(async () => {
        throw new HumanActionRequiredError({
          kind: "vercel-login",
          command: "vercel login",
          reason: "The Vercel CLI is not logged in.",
        });
      }),
    });

    await runIntegrationConnectCommand(
      output,
      "/project",
      "notion",
      "mcp.notion.com",
      undefined,
      { nonInteractive: true },
      deps,
    );

    expect(JSON.parse(output.errors[0]!)).toMatchObject({
      type: "blocked",
      status: "prerequisite_required",
      prerequisite: { kind: "command", code: "vercel-login", command: "vercel login" },
    });
    expect(process.exitCode).toBe(2);
    expect(deps.setupConnectionConnector).not.toHaveBeenCalled();
  });

  it("does not create an interactive prompter for a non-interactive command", async () => {
    const createPrompter = vi.fn(() => createFakePrompter().prompter);
    const deps = dependencies({ createPrompter });

    await runIntegrationConnectCommand(
      { log: vi.fn(), error: vi.fn() },
      "/project",
      "linear",
      "mcp.linear.app",
      undefined,
      { nonInteractive: true },
      deps,
    );

    expect(createPrompter).not.toHaveBeenCalled();
  });

  it("cleans up a newly-created connector when the installed file cannot be patched", async () => {
    const deps = dependencies({
      setupConnectionConnector: vi.fn(async () => ({
        kind: "created" as const,
        connectorUid: "linear/new",
        connectorId: "scl_new",
      })),
      updateConnectionConnectorUid: vi.fn(async () => ({ patched: false })),
    });

    await expect(
      runIntegrationConnect({
        appRoot: "/project",
        slug: "linear",
        service: "mcp.linear.app",
        dependencies: deps,
      }),
    ).rejects.toThrow("Could not update the connector");
    expect(deps.cleanupCreatedConnectionConnector).toHaveBeenCalledWith(
      expect.objectContaining({ connectorId: "scl_new", orgId: "team_1" }),
    );
  });

  it("emits blocked exit 2 on HeadlessPromptError and failed NDJSON exit 1 on unexpected errors", async () => {
    const { HeadlessPromptError } = await import("#setup/headless.js");
    const blockedOutput = {
      errors: [] as string[],
      log: vi.fn(),
      error: vi.fn((message: string) => blockedOutput.errors.push(message)),
    };
    const blockedDeps = dependencies({
      setupConnectionConnector: vi.fn(async () => {
        throw new HeadlessPromptError("Pick a connector");
      }),
    });

    await runIntegrationConnectCommand(
      blockedOutput,
      "/project",
      "linear",
      "mcp.linear.app",
      undefined,
      { nonInteractive: true },
      blockedDeps,
    );

    expect(JSON.parse(blockedOutput.errors[0]!)).toMatchObject({
      version: 1,
      type: "blocked",
      status: "prerequisite_required",
      prerequisite: { code: "interactive-prompt" },
    });
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    const failedOutput = {
      errors: [] as string[],
      log: vi.fn(),
      error: vi.fn((message: string) => failedOutput.errors.push(message)),
    };
    const failedDeps = dependencies({
      setupConnectionConnector: vi.fn(async () => {
        throw new Error("Connect CLI failed");
      }),
    });

    await runIntegrationConnectCommand(
      failedOutput,
      "/project",
      "linear",
      "mcp.linear.app",
      undefined,
      { nonInteractive: true },
      failedDeps,
    );

    expect(JSON.parse(failedOutput.errors[0]!)).toEqual({
      version: 1,
      type: "failed",
      item: "linear",
      message: "Connect CLI failed",
    });
    expect(process.exitCode).toBe(1);
  });
});
