import { describe, expect, test, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { provisionPhotonConnector } from "./connect.js";

describe("Photon Connect provisioning", () => {
  test("creates a native connector, detaches, then attaches the routed trigger", async () => {
    const runVercelCaptureStdout = vi.fn().mockResolvedValueOnce({
      ok: true as const,
      stdout: JSON.stringify({
        id: "scl_photon",
        uid: "photon/imessage0",
        supportedSubjectTypes: ["app"],
      }),
    });
    const runVercel = vi.fn(async () => true);

    await expect(
      provisionPhotonConnector({
        credentials: { projectId: "project-id", projectSecret: "project-secret" },
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/tmp/imessage0",
        slug: "imessage0",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).resolves.toEqual({ id: "scl_photon", uid: "photon/imessage0" });

    expect(runVercelCaptureStdout).toHaveBeenCalledWith(
      [
        "connect",
        "create",
        "photon",
        "--name",
        "imessage0",
        "--connector-type",
        "photon",
        "--data",
        "@-",
        "--triggers",
        "-F",
        "json",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({
        cwd: "/tmp/imessage0",
        nonInteractive: true,
        stdin: JSON.stringify({ projectId: "project-id", projectSecret: "project-secret" }),
      }),
    );
    expect(runVercel).toHaveBeenNthCalledWith(
      1,
      [
        "connect",
        "detach",
        "photon/imessage0",
        "--project",
        "prj_123",
        "--yes",
        "--scope",
        "team_123",
      ],
      expect.objectContaining({ cwd: "/tmp/imessage0", nonInteractive: true }),
    );
    expect(runVercel).toHaveBeenNthCalledWith(
      2,
      [
        "connect",
        "attach",
        "photon/imessage0",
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
      expect.objectContaining({ cwd: "/tmp/imessage0", nonInteractive: true }),
    );
  });

  test("fails closed when the default trigger destination cannot be removed", async () => {
    const runVercelCaptureStdout = vi.fn().mockResolvedValue({
      ok: true as const,
      stdout: JSON.stringify({
        id: "scl_photon",
        uid: "photon/imessage0",
        supportedSubjectTypes: ["app"],
      }),
    });
    const runVercel = vi.fn(async () => false);

    await expect(
      provisionPhotonConnector({
        credentials: { projectId: "project-id", projectSecret: "project-secret" },
        log: createFakePrompter().prompter.log,
        project: { orgId: "team_123", projectId: "prj_123" },
        projectRoot: "/tmp/imessage0",
        slug: "imessage0",
        deps: { runVercel, runVercelCaptureStdout },
      }),
    ).rejects.toThrow("default trigger destination could not be removed");
    expect(runVercel).toHaveBeenCalledOnce();
  });
});
