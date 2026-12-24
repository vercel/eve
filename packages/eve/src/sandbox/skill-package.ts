import type { SandboxSession } from "#shared/sandbox-session.js";
import { sha256BytesHex } from "#shared/sha256.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { resolveSandboxSkillRoot, resolveSandboxSkillWritePath } from "#sandbox/skill-paths.js";

const utf8Encoder = new TextEncoder();

export interface NormalizedSkillPackageFile {
  readonly content: Uint8Array;
  readonly relativePath: string;
}

export interface MaterializableSkillPackage {
  readonly deferred?: boolean;
  readonly description: string;
  readonly files: readonly NormalizedSkillPackageFile[];
  readonly license?: string;
  readonly content: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly name: string;
}

export function stripSkillFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

export function skillPackageRevision(skill: MaterializableSkillPackage): string {
  const chunks: Uint8Array[] = [];
  for (const file of skill.files) {
    chunks.push(utf8Encoder.encode(`${file.relativePath}\0${file.content.byteLength}\0`));
    chunks.push(file.content);
  }
  return sha256BytesHex(chunks);
}

export function normalizeSkillPackage(input: NamedSkillDefinition): MaterializableSkillPackage {
  assertSafeSkillPackageName(input.name);

  const files: NormalizedSkillPackageFile[] = [
    {
      content: utf8Encoder.encode(input.content),
      relativePath: "SKILL.md",
    },
  ];

  for (const [relativePath, content] of Object.entries(input.files ?? {})) {
    assertSafeSkillPackageFilePath(relativePath);
    files.push({
      content: contentToBytes(content),
      relativePath,
    });
  }

  files.sort((left, right) => comparePaths(left.relativePath, right.relativePath));

  return {
    deferred: input.deferred,
    description: input.description,
    files,
    license: input.license,
    content: input.content,
    metadata: input.metadata === undefined ? undefined : { ...input.metadata },
    name: input.name,
  };
}

export async function writeSkillPackagesToSandbox(input: {
  readonly sandbox: SandboxSession;
  readonly skills: readonly MaterializableSkillPackage[];
}): Promise<void> {
  if (input.skills.length === 0) return;
  const files = (
    await Promise.all(
      input.skills.map(
        async (skill) =>
          await Promise.all(
            skill.files.map(async (file) => ({
              content: file.content,
              path: await resolveSandboxSkillWritePath({
                name: skill.name,
                relativePath: file.relativePath,
                sandbox: input.sandbox,
              }),
            })),
          ),
      ),
    )
  ).flat();
  if (files.length === 0) return;
  await input.sandbox.writeFiles({ files });
}

export async function writeSkillPackageToSandbox(input: {
  readonly sandbox: SandboxSession;
  readonly skill: MaterializableSkillPackage;
}): Promise<void> {
  await writeSkillPackagesToSandbox({ sandbox: input.sandbox, skills: [input.skill] });
}

export async function removeSkillPackageFromSandbox(input: {
  readonly sandbox: SandboxSession;
  readonly name: string;
}): Promise<void> {
  assertSafeSkillPackageName(input.name);
  const root = await resolveSandboxSkillRoot({ sandbox: input.sandbox });

  await input.sandbox.removePath({
    force: true,
    path: `${root}/${input.name}`,
    recursive: true,
  });
}

function assertSafeSkillPackageName(name: string): void {
  if (
    name.length === 0 ||
    name.startsWith(".") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new Error(
      'Expected skill name to be a non-empty shell-safe path segment starting with an alphanumeric character and containing only alphanumerics, ".", "_", or "-".',
    );
  }
}

function assertSafeSkillPackageFilePath(relativePath: string): void {
  if (relativePath === "SKILL.md") {
    throw new Error('Skill package files must not include "SKILL.md"; eve generates it.');
  }

  if (
    relativePath.length === 0 ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    /^[A-Za-z]:/.test(relativePath) ||
    relativePath
      .split("/")
      .some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    throw new Error("Expected skill package file paths to be relative POSIX paths.");
  }
}

function contentToBytes(content: string | Uint8Array): Uint8Array {
  if (typeof content === "string") {
    return utf8Encoder.encode(content);
  }

  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
}

function comparePaths(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
