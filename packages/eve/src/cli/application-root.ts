import type { ResolvedDiscoveryProject } from "#discover/project.js";

export async function resolveCliApplicationProject(
  cwd: string = process.cwd(),
): Promise<ResolvedDiscoveryProject> {
  const { resolveDiscoveryProject } = await import("#discover/project.js");
  return resolveDiscoveryProject(cwd);
}

export async function findCliApplicationRoot(
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  const { DiscoveryProjectResolutionError, resolveDiscoveryProject } =
    await import("#discover/project.js");
  try {
    return (await resolveDiscoveryProject(cwd)).appRoot;
  } catch (error) {
    if (error instanceof DiscoveryProjectResolutionError) return undefined;
    throw error;
  }
}
