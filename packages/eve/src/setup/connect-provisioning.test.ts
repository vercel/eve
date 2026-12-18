import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import {
  createConnectConnector,
  parseCreatedConnectConnector,
  replaceConnectTrigger,
} from "./connect-provisioning.js";

const onOutput = vi.fn();

function options(runVercel = vi.fn(async () => true)) {
  return {
    connectorUid: "photon/my-agent",
    projectRoot: "/project",
    triggerPath: "/eve/v1/photon",
    onOutput,
    deps: { runVercel },
  };
}

describe("parseCreatedConnectConnector", () => {
  it("parses an app-scoped connector by default and rejects non-app or invalid payloads", () => {
    expect(
      parseCreatedConnectConnector(
        JSON.stringify({
          id: "scl_1",
          uid: "discord/agent",
          supportedSubjectTypes: ["app"],
        }),
      ),
    ).toEqual({ id: "scl_1", uid: "discord/agent" });
    expect(
      parseCreatedConnectConnector(
        JSON.stringify({ id: "scl_1", uid: "discord/agent", supportedSubjectTypes: ["user"] }),
      ),
    ).toBeUndefined();
    expect(
      parseCreatedConnectConnector(
        JSON.stringify({ id: "", uid: "discord/agent", supportedSubjectTypes: ["app"] }),
      ),
    ).toBeUndefined();
    expect(parseCreatedConnectConnector("not json")).toBeUndefined();
  });

  it("accepts connectors without supportedSubjectTypes when requireAppSubject is false", () => {
    expect(
      parseCreatedConnectConnector(JSON.stringify({ id: "scl_teams", uid: "microsoft-teams/a" }), {
        requireAppSubject: false,
      }),
    ).toEqual({ id: "scl_teams", uid: "microsoft-teams/a" });
  });
});

describe("replaceConnectTrigger", () => {
  it("replaces a project-scoped production trigger destination", async () => {
    const runVercel = vi.fn(async () => true);

    await expect(
      replaceConnectTrigger({
        ...options(runVercel),
        projectId: "prj_123",
        orgId: "team_123",
        environment: "production",
      }),
    ).resolves.toEqual({ state: "attached" });

    expect(runVercel).toHaveBeenNthCalledWith(
      1,
      [
        "connect",
        "detach",
        "photon/my-agent",
        "--project",
        "prj_123",
        "--yes",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
    expect(runVercel).toHaveBeenNthCalledWith(
      2,
      [
        "connect",
        "attach",
        "photon/my-agent",
        "--project",
        "prj_123",
        "--environment",
        "production",
        "--triggers",
        "--trigger-path",
        "/eve/v1/photon",
        "--yes",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
  });

  it("does not attach when detaching fails", async () => {
    const runVercel = vi.fn(async () => false);

    await expect(replaceConnectTrigger(options(runVercel))).resolves.toEqual({
      state: "detach-failed",
    });
    expect(runVercel).toHaveBeenCalledOnce();
  });
});

describe("createConnectConnector", () => {
  it("includes Vercel stderr when connector creation fails", async () => {
    await expect(
      createConnectConnector({
        service: "photon",
        label: "Photon",
        name: "imessage0",
        triggerPath: "/eve/v1/photon",
        attachPhase: "Connecting Photon credentials...",
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        deps: {
          runVercel: vi.fn(),
          runVercelCaptureStdout: vi.fn(async () => ({
            ok: false,
            stdout: "",
            stderr: 'Error: A connector named "imessage0" already exists.',
          })),
        },
      }),
    ).rejects.toThrow(
      'Photon connector creation failed:\nError: A connector named "imessage0" already exists.',
    );
  });

  it("attaches directly without detaching when createWithTriggers is false", async () => {
    const runVercelCaptureStdout = vi.fn(async () => ({
      ok: true as const,
      stdout: JSON.stringify({ id: "scl_teams", uid: "microsoft-teams/agent" }),
      stderr: "",
    }));
    const runVercel = vi.fn(async () => true);

    await expect(
      createConnectConnector({
        service: "microsoft-teams",
        label: "Microsoft Teams",
        name: "Agent",
        createWithTriggers: false,
        requireAppSubject: false,
        triggerPath: "/eve/v1/teams",
        attachPhase: "Connecting Microsoft Teams activities…",
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).resolves.toEqual({ id: "scl_teams", uid: "microsoft-teams/agent" });

    expect(runVercel).toHaveBeenCalledOnce();
    expect(runVercel).toHaveBeenCalledWith(
      [
        "connect",
        "attach",
        "microsoft-teams/agent",
        "--project",
        "prj_123",
        "--environment",
        "production",
        "--triggers",
        "--trigger-path",
        "/eve/v1/teams",
        "--yes",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
  });
});
