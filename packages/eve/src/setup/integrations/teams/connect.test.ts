import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { provisionTeamsConnector } from "./connect.js";

describe("Microsoft Teams Connect provisioning", () => {
  it("delegates app creation to Connect and registers the trigger destination", async () => {
    const runVercelCaptureStdout = vi.fn(async () => ({
      ok: true as const,
      stdout: JSON.stringify({ id: "scl_teams", uid: "microsoft-teams/agent" }),
      stderr: "",
    }));
    const runVercel = vi.fn(async () => true);

    await expect(
      provisionTeamsConnector({
        name: "Agent",
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).resolves.toEqual({ id: "scl_teams", uid: "microsoft-teams/agent" });

    expect(runVercelCaptureStdout).toHaveBeenCalledWith(
      [
        "connect",
        "create",
        "microsoft-teams",
        "--name",
        "Agent",
        "-F",
        "json",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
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

  it("reports the recovery command when trigger registration fails", async () => {
    const runVercelCaptureStdout = vi.fn(async () => ({
      ok: true as const,
      stdout: JSON.stringify({ id: "scl_teams", uid: "microsoft-teams/agent" }),
      stderr: "",
    }));
    const runVercel = vi.fn(async () => false);

    await expect(
      provisionTeamsConnector({
        name: "Agent",
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).rejects.toThrow(
      "vercel connect attach microsoft-teams/agent --project prj_123 --environment production --triggers --trigger-path /eve/v1/teams --yes --scope team_123",
    );
  });
});
