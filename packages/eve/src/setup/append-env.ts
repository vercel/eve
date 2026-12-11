import { chmod, lstat, readFile, realpath } from "node:fs/promises";
import { parseEnv } from "node:util";

import { atomicWriteFile } from "#shared/atomic-write-file.js";

export interface AppendEnvOptions {
  force?: boolean;
}

export interface AppendEnvResult {
  written: string[];
  skipped: string[];
}

export interface ApplyEnvUpdatesResult extends AppendEnvResult {
  content: string;
}

const ENV_KEY_LINE = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u;

function matchEnvLineKey(line: string): { key: string; exportPrefix: string } | undefined {
  const match = ENV_KEY_LINE.exec(line);
  if (match === null) return undefined;
  return { exportPrefix: match[1] ?? "", key: match[2]! };
}

function unquoteFallbackValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseEnvFallback(contents: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/u)) {
    const matched = matchEnvLineKey(line);
    if (matched === undefined) continue;
    const eqIndex = line.indexOf("=");
    result[matched.key] = unquoteFallbackValue(line.slice(eqIndex + 1));
  }
  return result;
}

export function parseEnvValues(contents: string): Record<string, string> {
  try {
    const parsed = parseEnv(contents);
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== undefined) result[key] = value;
    }
    return result;
  } catch {
    return parseEnvFallback(contents);
  }
}

export function readEnvValue(contents: string | undefined, key: string): string | undefined {
  if (contents === undefined || contents.length === 0) return undefined;
  const parsed = parseEnvValues(contents);
  return Object.hasOwn(parsed, key) ? parsed[key] : undefined;
}

export function hasEnvKey(contents: string, key: string): boolean {
  for (const line of contents.split(/\r?\n/u)) {
    if (matchEnvLineKey(line)?.key === key) return true;
  }
  return false;
}

export function applyEnvUpdates(
  existing: string,
  values: Record<string, string>,
  options: AppendEnvOptions = {},
): ApplyEnvUpdatesResult {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing.length === 0 ? [] : existing.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const written: string[] = [];
  const skipped: string[] = [];

  for (const [key, value] of Object.entries(values)) {
    const matchIndex = lines.findIndex((line) => matchEnvLineKey(line)?.key === key);
    if (matchIndex >= 0) {
      if (options.force) {
        const matched = matchEnvLineKey(lines[matchIndex]!)!;
        lines[matchIndex] = `${matched.exportPrefix}${key}=${value}`;
        written.push(key);
      } else {
        skipped.push(key);
      }
    } else {
      lines.push(`${key}=${value}`);
      written.push(key);
    }
  }

  const content = lines.length === 0 ? "" : `${lines.join(eol)}${eol}`;
  return { content, written, skipped };
}

async function resolveAtomicEnvTarget(
  envPath: string,
): Promise<{ targetPath: string; mode?: number }> {
  try {
    const stats = await lstat(envPath);
    if (stats.isSymbolicLink()) {
      const resolved = await realpath(envPath);
      const targetStats = await lstat(resolved).catch(() => undefined);
      return {
        targetPath: resolved,
        mode: targetStats === undefined ? undefined : targetStats.mode & 0o777,
      };
    }
    return { targetPath: envPath, mode: stats.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { targetPath: envPath };
    }
    throw error;
  }
}

export async function appendEnv(
  envPath: string,
  values: Record<string, string>,
  options: AppendEnvOptions = {},
): Promise<AppendEnvResult> {
  let existing = "";
  let existed = false;
  try {
    existing = await readFile(envPath, "utf8");
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const { content, written, skipped } = applyEnvUpdates(existing, values, options);
  if (written.length === 0 && existed) {
    return { written, skipped };
  }

  const { targetPath, mode } = await resolveAtomicEnvTarget(envPath);
  await atomicWriteFile(targetPath, content);
  if (mode !== undefined && process.platform !== "win32") {
    await chmod(targetPath, mode);
  }

  return { written, skipped };
}
