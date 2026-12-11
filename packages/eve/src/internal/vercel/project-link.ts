import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

export interface VercelProjectLink {
  readonly projectId: string;
  readonly orgId: string;
  readonly projectName?: string;
}

interface VercelRepoProject {
  readonly directory: string;
  readonly id: string;
  readonly name: string;
  readonly orgId?: string;
}

interface VercelRepoLink {
  readonly orgId?: string;
  readonly projects: readonly VercelRepoProject[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseVercelProjectLink(value: unknown): VercelProjectLink | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!isNonEmptyString(record.projectId) || !isNonEmptyString(record.orgId)) return undefined;
  if (record.projectName !== undefined && !isNonEmptyString(record.projectName)) return undefined;
  return {
    orgId: record.orgId,
    projectId: record.projectId,
    ...(record.projectName !== undefined && { projectName: record.projectName }),
  };
}

function parseVercelRepoProject(value: unknown): VercelRepoProject | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    !isNonEmptyString(record.directory) ||
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.name)
  ) {
    return undefined;
  }
  if (record.orgId !== undefined && !isNonEmptyString(record.orgId)) return undefined;
  return {
    directory: record.directory,
    id: record.id,
    name: record.name,
    ...(record.orgId !== undefined && { orgId: record.orgId }),
  };
}

function parseVercelRepoLink(value: unknown): VercelRepoLink | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.orgId !== undefined && !isNonEmptyString(record.orgId)) return undefined;
  if (!Array.isArray(record.projects)) return undefined;
  const projects: VercelRepoProject[] = [];
  for (const item of record.projects) {
    const parsed = parseVercelRepoProject(item);
    if (parsed === undefined) return undefined;
    projects.push(parsed);
  }
  return {
    ...(record.orgId !== undefined && { orgId: record.orgId }),
    projects,
  };
}

function normalizeDirectory(directory: string): string {
  return directory === "." ? directory : directory.replaceAll("\\", "/").replace(/\/+$/, "");
}

function containsDirectory(directory: string, path: string): boolean {
  return directory === "." || path === directory || path.startsWith(`${directory}/`);
}

function resolveRepoProject(
  repo: VercelRepoLink,
  repoRoot: string,
  projectPath: string,
): VercelProjectLink | undefined {
  const path = normalizeDirectory(relative(repoRoot, projectPath));
  const matches = repo.projects.filter((project) =>
    containsDirectory(normalizeDirectory(project.directory), path),
  );
  const deepestDirectoryLength = Math.max(...matches.map((project) => project.directory.length));
  const deepestMatches = matches.filter(
    (project) => project.directory.length === deepestDirectoryLength,
  );
  const project = deepestMatches.length === 1 ? deepestMatches[0] : undefined;
  if (project === undefined) return undefined;

  const orgId = project.orgId ?? repo.orgId;
  return orgId === undefined
    ? undefined
    : { orgId, projectId: project.id, projectName: project.name };
}

async function readProjectFile(projectPath: string): Promise<VercelProjectLink | undefined> {
  try {
    const raw = await readFile(join(projectPath, ".vercel", "project.json"), "utf8");
    return parseVercelProjectLink(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function readRepoFile(repoRoot: string): Promise<VercelRepoLink | undefined> {
  try {
    const raw = await readFile(join(repoRoot, ".vercel", "repo.json"), "utf8");
    return parseVercelRepoLink(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function readRepoProjectLink(projectPath: string): Promise<VercelProjectLink | undefined> {
  let repoRoot = projectPath;
  while (true) {
    const repo = await readRepoFile(repoRoot);
    if (repo !== undefined) return resolveRepoProject(repo, repoRoot, projectPath);

    const parent = dirname(repoRoot);
    if (parent === repoRoot) return undefined;
    repoRoot = parent;
  }
}

export async function readVercelProjectLink(
  projectPath: string,
): Promise<VercelProjectLink | undefined> {
  return (await readProjectFile(projectPath)) ?? (await readRepoProjectLink(projectPath));
}
