import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { provisionGitHubConnector } from "./connect.js";

describe("GitHub Connect provisioning", () => {
  it("creates the connector and replaces its trigger", async () => {
    const runVercelCaptureStdout = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        stdout: JSON.stringify({
          id: "scl_github",
          uid: "github/agent",
          supportedSubjectTypes: ["app"],
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        ok: true as const,
        stdout: JSON.stringify({
          data: { appSlug: "agent" },
          id: "scl_github",
          type: "github",
          uid: "github/agent",
        }),
        stderr: "",
      });
    const runVercel = vi.fn(async () => true);

    await expect(
      provisionGitHubConnector({
        events: ["issue_comment", "pull_request_review_comment"],
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/project",
        slug: "agent",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).resolves.toEqual({ appSlug: "agent", id: "scl_github", uid: "github/agent" });

    expect(runVercelCaptureStdout).toHaveBeenCalledWith(
      [
        "connect",
        "create",
        "github",
        "--name",
        "agent",
        "--triggers",
        "--trigger-event",
        "issue_comment",
        "--trigger-event",
        "pull_request_review_comment",
        "-F",
        "json",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
    expect(runVercelCaptureStdout).toHaveBeenNthCalledWith(
      2,
      ["api", "/v1/connect/connectors/scl_github", "--scope", "team_123", "--raw"],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
    expect(runVercel).toHaveBeenNthCalledWith(
      1,
      ["connect", "detach", "github/agent", "--project", "prj_123", "--yes", "--scope", "team_123"],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
    expect(runVercel).toHaveBeenNthCalledWith(
      2,
      [
        "connect",
        "attach",
        "github/agent",
        "--project",
        "prj_123",
        "--environment",
        "production",
        "--triggers",
        "--trigger-path",
        "/eve/v1/github",
        "--yes",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/project", nonInteractive: true }),
    );
  });
});
