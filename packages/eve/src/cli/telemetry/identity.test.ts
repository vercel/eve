import { describe, expect, it } from "vitest";

import {
  hashEveTelemetryProject,
  parseOriginRemoteUrlFromGitConfig,
  resolveEveTelemetryProjectId,
} from "#cli/telemetry/identity.js";

const identity = { installationId: "installation_123", projectSalt: "project_salt_123" };

describe("eve CLI telemetry identity", () => {
  it("uses the Git remote before environment and working-directory fallbacks", async () => {
    const projectId = await resolveEveTelemetryProjectId({
      cwd: "/project",
      repositoryUrl: "https://example.com/environment.git",
      identity,
      getGitRemote: async () => "git@example.com:owner/project.git",
    });

    expect(projectId).toBe(hashEveTelemetryProject(identity, "git@example.com:owner/project.git"));
    expect(projectId).not.toBe("git@example.com:owner/project.git");
  });

  it("uses the repository environment variable before the working directory", async () => {
    const projectId = await resolveEveTelemetryProjectId({
      cwd: "/project",
      repositoryUrl: "https://example.com/environment.git",
      identity,
      getGitRemote: async () => undefined,
    });

    expect(projectId).toBe(
      hashEveTelemetryProject(identity, "https://example.com/environment.git"),
    );
  });

  it("uses the working directory when no repository identifier is available", async () => {
    const projectId = await resolveEveTelemetryProjectId({
      cwd: "/project",
      identity,
      getGitRemote: async () => undefined,
    });

    expect(projectId).toBe(hashEveTelemetryProject(identity, "/project"));
  });

  it("uses different hashes for different salts", () => {
    expect(hashEveTelemetryProject(identity, "project")).not.toBe(
      hashEveTelemetryProject({ ...identity, projectSalt: "other_salt" }, "project"),
    );
  });

  it("parses remote.origin.url from local git config content", () => {
    const config = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[remote "upstream"]',
      "\turl = https://github.com/other/repo.git",
      '[remote "origin"]',
      '\turl = "git@github.com:vercel/eve.git" # trailing comment',
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    ].join("\n");
    expect(parseOriginRemoteUrlFromGitConfig(config)).toBe("git@github.com:vercel/eve.git");
  });

  it("uses the last url entry in remote.origin and ignores other remotes", () => {
    const config = [
      '[remote "origin"]',
      "\turl = https://example.com/first.git",
      "\turl = https://example.com/second.git",
      '[remote "fork"]',
      "\turl = https://example.com/fork.git",
    ].join("\n");
    expect(parseOriginRemoteUrlFromGitConfig(config)).toBe("https://example.com/second.git");
    expect(parseOriginRemoteUrlFromGitConfig('[remote "fork"]\n\turl = https://a/b.git')).toBe(
      undefined,
    );
  });
});
