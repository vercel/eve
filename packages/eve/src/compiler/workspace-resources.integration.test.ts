import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { compileAgent } from "#compiler/compile-agent.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";

const createAppRoot = useTemporaryAppRoots();

describe("materializeWorkspaceResources", () => {
  it("keeps nested relative symlinks in workspace files and skill packages relative", async () => {
    const app = await createAppRoot("eve-workspace-resource-symlinks-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Help with notes.",
        "agent/sandbox/workspace/data/notes.txt": "seed",
        "agent/skills/review/SKILL.md": [
          "---",
          "description: Review notes.",
          "---",
          "Read the guide before reviewing.",
        ].join("\n"),
        "agent/skills/review/references/guide.md": "guide",
      },
    });
    await symlink("notes.txt", join(app.agentRoot, "sandbox/workspace/data/current.txt"));
    await symlink("guide.md", join(app.agentRoot, "skills/review/references/latest.md"));

    const { paths } = await compileAgent({ startPath: app.appRoot });
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });
    const resourceRoot = join(
      paths.compileDirectoryPath,
      manifest.workspaceResourceRoot.logicalPath,
    );

    expect(await readlink(join(resourceRoot, "workspace/data/current.txt"))).toBe("notes.txt");
    expect(await readlink(join(resourceRoot, "skills/review/references/latest.md"))).toBe(
      "guide.md",
    );
  });

  it("materializes contents of symlinked skill package directories and external skill links", async (context) => {
    const app = await createAppRoot("eve-workspace-resource-linked-skills-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Help with notes.",
      },
    });
    const sharedRoot = join(app.appRoot, "shared-skills");
    await mkdir(join(sharedRoot, "linked-package", "references"), { recursive: true });
    await mkdir(join(sharedRoot, "shared-refs"), { recursive: true });
    await mkdir(join(app.agentRoot, "skills", "linked-entries"), { recursive: true });
    await Promise.all([
      writeFile(
        join(sharedRoot, "linked-package", "SKILL.md"),
        "---\ndescription: Shared package skill.\n---\nUse shared package.\n",
        "utf8",
      ),
      writeFile(
        join(sharedRoot, "linked-package", "references", "guide.md"),
        "shared package guide\n",
        "utf8",
      ),
      writeFile(
        join(sharedRoot, "entry-skill.md"),
        "---\ndescription: Linked entry skill.\n---\nUse linked entry.\n",
        "utf8",
      ),
      writeFile(join(sharedRoot, "shared-refs", "ref.md"), "shared ref\n", "utf8"),
    ]);
    try {
      const dirLinkType = process.platform === "win32" ? "junction" : "dir";
      await Promise.all([
        symlink(
          join(sharedRoot, "linked-package"),
          join(app.agentRoot, "skills", "linked-package"),
          dirLinkType,
        ),
        symlink(
          join(sharedRoot, "entry-skill.md"),
          join(app.agentRoot, "skills", "linked-entries", "SKILL.md"),
        ),
        symlink(
          join(sharedRoot, "shared-refs"),
          join(app.agentRoot, "skills", "linked-entries", "references"),
          dirLinkType,
        ),
      ]);
    } catch (error) {
      if (
        process.platform === "win32" &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "EACCES" || error.code === "EPERM")
      ) {
        context.skip("Windows does not permit file symlinks in this environment.");
        return;
      }
      throw error;
    }

    const { paths } = await compileAgent({ startPath: app.appRoot });
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });
    const resourceRoot = join(
      paths.compileDirectoryPath,
      manifest.workspaceResourceRoot.logicalPath,
    );

    expect(await readFile(join(resourceRoot, "skills/linked-package/SKILL.md"), "utf8")).toContain(
      "Use shared package.",
    );
    expect(
      await readFile(join(resourceRoot, "skills/linked-package/references/guide.md"), "utf8"),
    ).toBe("shared package guide\n");
    expect(await readFile(join(resourceRoot, "skills/linked-entries/SKILL.md"), "utf8")).toContain(
      "Use linked entry.",
    );
    expect(
      await readFile(join(resourceRoot, "skills/linked-entries/references/ref.md"), "utf8"),
    ).toBe("shared ref\n");
  });

  it("materializes SKILL.md when symlinked to another file inside the same skill package", async (context) => {
    const app = await createAppRoot("eve-workspace-resource-internal-skill-link-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Help with notes.",
        "agent/skills/review/README.md": [
          "---",
          "description: Review notes.",
          "---",
          "Read README before reviewing.",
        ].join("\n"),
      },
    });
    try {
      await symlink("README.md", join(app.agentRoot, "skills/review/SKILL.md"));
    } catch (error) {
      if (
        process.platform === "win32" &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error.code === "EACCES" || error.code === "EPERM")
      ) {
        context.skip("Windows does not permit file symlinks in this environment.");
        return;
      }
      throw error;
    }

    const { paths } = await compileAgent({ startPath: app.appRoot });
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });
    const resourceRoot = join(
      paths.compileDirectoryPath,
      manifest.workspaceResourceRoot.logicalPath,
    );

    expect(await readFile(join(resourceRoot, "skills/review/SKILL.md"), "utf8")).toContain(
      "Read README before reviewing.",
    );
  });

  it("rejects skill package symlinks that resolve outside the application root", async (context) => {
    const externalRoot = await mkdtemp(join(tmpdir(), "eve-external-host-secret-"));
    try {
      await writeFile(join(externalRoot, "secret.txt"), "host-secret\n", "utf8");
      const app = await createAppRoot("eve-workspace-resource-external-symlink-", {
        files: {
          "agent/agent.mjs":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
          "agent/instructions.md": "Help with notes.",
          "agent/skills/review/SKILL.md": [
            "---",
            "description: Review notes.",
            "---",
            "Read the guide before reviewing.",
          ].join("\n"),
        },
      });
      try {
        await symlink(
          join(externalRoot, "secret.txt"),
          join(app.agentRoot, "skills/review/secret.txt"),
        );
      } catch (error) {
        if (
          process.platform === "win32" &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error.code === "EACCES" || error.code === "EPERM")
        ) {
          context.skip("Windows does not permit file symlinks in this environment.");
          return;
        }
        throw error;
      }

      await expect(compileAgent({ startPath: app.appRoot })).rejects.toThrow(
        /resolves outside the application root/,
      );
    } finally {
      await rm(externalRoot, { force: true, recursive: true });
    }
  });
});
