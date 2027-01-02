import {
  assertSafeSkillPackageName,
  normalizeSkillPackage,
  skillPackageRevision,
  stripSkillFrontmatter,
  type MaterializableSkillPackage,
  type NormalizedSkillPackageFile,
} from "#agent-config/skill-package.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { resolveSandboxSkillRoot, resolveSandboxSkillWritePath } from "#sandbox/skill-paths.js";

export {
  normalizeSkillPackage,
  skillPackageRevision,
  stripSkillFrontmatter,
  type MaterializableSkillPackage,
  type NormalizedSkillPackageFile,
};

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
