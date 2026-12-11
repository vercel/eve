import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const GIT_TIMEOUT_MS = 1_000;
const GIT_INCLUDE_SECTION = /^\s*\[include(?:if)?[\s"\]]/im;
const GIT_SECTION_HEADER = /^\s*\[([^\]]+)\]/;
const GIT_ORIGIN_SECTION = /^remote(?:\s+"origin"|\.origin)$/i;
const GIT_URL_LINE = /^\s*url\s*=\s*(.*)$/i;

export type EveCliTelemetryIdentity = {
  readonly installationId: string;
  readonly projectSalt: string;
};

export function createEveTelemetryIdentity(): EveCliTelemetryIdentity {
  return { installationId: randomUUID(), projectSalt: randomUUID() };
}

export function isEphemeralEveTelemetryEnvironment(): boolean {
  return Boolean(process.env.CI) || existsSync("/.dockerenv");
}

export function hashEveTelemetryProject(identity: EveCliTelemetryIdentity, value: string): string {
  return createHash("sha256").update(identity.projectSalt).update(value).digest("hex");
}

export async function resolveEveTelemetryProjectId(input: {
  readonly cwd?: string;
  readonly repositoryUrl?: string;
  readonly getGitRemote?: (cwd: string) => Promise<string | undefined>;
  readonly identity: EveCliTelemetryIdentity;
}): Promise<string> {
  const cwd = input.cwd ?? process.cwd();
  const gitRemote = await (input.getGitRemote ?? getGitRemote)(cwd);
  return hashEveTelemetryProject(
    input.identity,
    gitRemote ?? input.repositoryUrl ?? process.env.REPOSITORY_URL ?? cwd,
  );
}

async function getGitRemote(cwd: string): Promise<string | undefined> {
  const configPath = await findLocalGitConfigPath(cwd);
  if (configPath === undefined) {
    return undefined;
  }
  try {
    const content = await readFile(configPath, "utf8");
    if (GIT_INCLUDE_SECTION.test(content)) {
      return await getGitRemoteViaCli(cwd);
    }
    return parseOriginRemoteUrlFromGitConfig(content);
  } catch {
    return await getGitRemoteViaCli(cwd);
  }
}

async function getGitRemoteViaCli(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await runFile("git", ["config", "--local", "--get", "remote.origin.url"], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    const value = stdout.trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

async function findLocalGitConfigPath(cwd: string): Promise<string | undefined> {
  let current = resolve(cwd);
  while (true) {
    const gitEntry = join(current, ".git");
    try {
      const entryStat = await stat(gitEntry);
      if (entryStat.isDirectory()) {
        return join(gitEntry, "config");
      }
      if (entryStat.isFile()) {
        const pointer = await readFile(gitEntry, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(pointer);
        if (match === null) return undefined;
        const gitDir = resolve(current, match[1]!.trim());
        try {
          const commonDirRaw = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
          if (commonDirRaw !== "") {
            return join(resolve(gitDir, commonDirRaw), "config");
          }
        } catch {}
        return join(gitDir, "config");
      }
    } catch {}
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function parseOriginRemoteUrlFromGitConfig(content: string): string | undefined {
  let inOriginRemote = false;
  let lastUrl: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const sectionMatch = GIT_SECTION_HEADER.exec(rawLine);
    if (sectionMatch !== null) {
      inOriginRemote = GIT_ORIGIN_SECTION.test(sectionMatch[1]!.trim());
      continue;
    }
    if (!inOriginRemote) continue;
    const urlMatch = GIT_URL_LINE.exec(rawLine);
    if (urlMatch === null) continue;
    const parsed = parseGitConfigValue(urlMatch[1]!);
    if (parsed !== "") {
      lastUrl = parsed;
    }
  }
  return lastUrl;
}

function parseGitConfigValue(raw: string): string {
  let inQuotes = false;
  let escaped = false;
  let result = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      result += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    result += ch;
  }
  return result.trim();
}
