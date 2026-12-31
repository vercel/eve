import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createDiskSkillFileSource,
  MAX_SKILL_FILE_BYTES,
  type SkillFileSource,
} from "#channel/skill-files.js";

describe("createDiskSkillFileSource", () => {
  let root: string;
  let source: SkillFileSource;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "eve-skill-files-"));
    const skills = join(root, "skills");
    const alias = join(root, "alias");
    const outside = join(root, "outside");
    await mkdir(join(skills, "triage", "references"), { recursive: true });
    await mkdir(join(skills, "triage", "templates", "regional"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(skills, "triage", "SKILL.md"), "# Triage\n");
    await writeFile(join(skills, "triage", "references", "api.md"), "api\n");
    await writeFile(join(skills, "triage", "big.bin"), new Uint8Array(MAX_SKILL_FILE_BYTES + 1));
    await writeFile(join(outside, "secret.md"), "secret\n");
    await symlink(join(outside, "secret.md"), join(skills, "triage", "leaked.md"));
    await symlink(outside, join(skills, "triage", "escape"));
    await symlink(join(skills, "triage"), join(skills, "linked"));
    await symlink(skills, alias);
    source = createDiskSkillFileSource(alias);
  });

  afterAll(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("lists only regular files reached through real directories", async () => {
    await expect(source.listFiles("triage")).resolves.toEqual([
      { path: "SKILL.md", size: 9 },
      { path: "big.bin", size: MAX_SKILL_FILE_BYTES + 1 },
      { path: "references/api.md", size: 4 },
    ]);
    await expect(source.listFiles("linked")).resolves.toEqual([]);
    await expect(source.listFiles("missing")).resolves.toEqual([]);
  });

  it("lists every real directory, empty ones included", async () => {
    await expect(source.listDirectories("triage")).resolves.toEqual([
      "references",
      "templates",
      "templates/regional",
    ]);
    await expect(source.listDirectories("linked")).resolves.toEqual([]);
    await expect(source.listDirectories("missing")).resolves.toEqual([]);
  });

  it("reads regular files under the real skill root", async () => {
    await expect(source.readFile("triage", "SKILL.md")).resolves.toEqual(
      new TextEncoder().encode("# Triage\n"),
    );
    await expect(source.readFile("triage", "references/api.md")).resolves.toEqual(
      new TextEncoder().encode("api\n"),
    );
  });

  it.each([
    ["linked", "SKILL.md", "unknown-file"],
    ["missing", "SKILL.md", "unknown-file"],
    ["triage", "missing.md", "unknown-file"],
    ["triage", "references/missing.md", "unknown-file"],
    ["triage", "SKILL.md/below", "unknown-file"],
    ["triage", "references", "unknown-file"],
    ["triage", "leaked.md", "unknown-file"],
    ["triage", "escape/secret.md", "unknown-file"],
    ["triage", "big.bin", "too-large"],
  ])("refuses %s/%s as %s", async (skill, path, code) => {
    await expect(source.readFile(skill, path)).rejects.toMatchObject({ code });
  });

  it.each(["", ".", "..", "../outside", "triage/references", "triage\\references", "triage\0"])(
    "rejects invalid skill segment %j across list and read operations",
    async (skill) => {
      await expect(source.listFiles(skill)).rejects.toMatchObject({ code: "invalid-path" });
      await expect(source.listDirectories(skill)).rejects.toMatchObject({ code: "invalid-path" });
      await expect(source.readFile(skill, "SKILL.md")).rejects.toMatchObject({
        code: "invalid-path",
      });
    },
  );

  it.each([
    "",
    "./SKILL.md",
    "../outside/secret.md",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "references\\api.md",
    "references//api.md",
    "SKILL.md\0",
  ])(
    "rejects invalid file path %j directly in createDiskSkillFileSource.readFile",
    async (path) => {
      await expect(source.readFile("triage", path)).rejects.toMatchObject({
        code: "invalid-path",
      });
    },
  );
});
