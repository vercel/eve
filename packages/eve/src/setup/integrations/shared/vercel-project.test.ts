import { beforeEach, describe, expect, it, vi } from "vitest";

const { readProjectLink } = vi.hoisted(() => ({ readProjectLink: vi.fn() }));

vi.mock("#setup/project-resolution.js", () => ({ readProjectLink }));

import { resolveIntegrationVercelProject } from "./vercel-project.js";

beforeEach(() => {
  readProjectLink.mockReset();
});

describe("resolveIntegrationVercelProject", () => {
  it("returns an existing project link", async () => {
    readProjectLink.mockResolvedValue({ orgId: "team", projectId: "project" });
    await expect(
      resolveIntegrationVercelProject({ appRoot: "/project", integration: "Slack" }),
    ).resolves.toEqual({ orgId: "team", projectId: "project" });
    expect(readProjectLink).toHaveBeenCalledWith("/project");
  });
  it("requires the caller to link an unresolved project", async () => {
    readProjectLink.mockResolvedValue(undefined);
    await expect(
      resolveIntegrationVercelProject({ appRoot: "/project", integration: "Slack" }),
    ).rejects.toMatchObject({
      prerequisite: { kind: "command", code: "vercel-project-link", command: "eve link" },
    });
  });
});
