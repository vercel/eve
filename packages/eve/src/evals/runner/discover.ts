import { access, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import type { EveEval, EveEvalConfig, EveEvalDefinition } from "#evals/types.js";

const EVAL_FILE_SUFFIX = ".eval.ts";

const EVAL_CONFIG_FILE = "evals.config.ts";

const ARRAY_INDEX_PAD = 4;

export async function discoverEvalFiles(
  appRoot: string,
  evalsDir: string = join(appRoot, "evals"),
): Promise<string[]> {
  const files: string[] = [];

  try {
    await collectEvalFiles(evalsDir, files);
  } catch (error) {
    if (isNoEntryError(error)) {
      return [];
    }
    throw error;
  }

  files.sort((a, b) => relative(evalsDir, a).localeCompare(relative(evalsDir, b)));
  return files;
}

export async function findMisplacedEvalDirs(appRoot: string): Promise<string[]> {
  const agentDir = join(appRoot, "agent");
  const dirs = new Set<string>();

  try {
    await collectMisplacedEvalDirs(agentDir, appRoot, dirs);
  } catch (error) {
    if (isNoEntryError(error)) {
      return [];
    }
    throw error;
  }

  return [...dirs].sort((a, b) => a.localeCompare(b));
}

function deriveEvalId(evalsDir: string, filePath: string): string {
  const relativePath = relative(evalsDir, filePath).split(/[\\/]/u).join("/");

  if (relativePath.endsWith(EVAL_FILE_SUFFIX)) {
    return relativePath.slice(0, -EVAL_FILE_SUFFIX.length);
  }

  return relativePath;
}

export function matchesEvalFilter(evalId: string, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  return filters.some((filter) => evalId === filter || evalId.startsWith(`${filter}/`));
}

export async function importEvalFile(evalsDir: string, filePath: string): Promise<EveEval[]> {
  const module = (await loadAuthoredModuleNamespace(filePath)) as Record<string, unknown>;
  const exported = module.default;
  const fileId = deriveEvalId(evalsDir, filePath);

  if (isEveEvalDefinition(exported)) {
    return [{ ...exported, id: fileId }];
  }

  if (Array.isArray(exported)) {
    return exported.map((definition, index) => {
      if (!isEveEvalDefinition(definition)) {
        throw new Error(
          `Eval file "${filePath}" exports an array whose entry at index ${index} is not ` +
            `a valid EveEval. Use defineEval() to create every entry.`,
        );
      }
      return { ...definition, id: `${fileId}/${String(index).padStart(ARRAY_INDEX_PAD, "0")}` };
    });
  }

  throw new Error(
    `Eval file "${filePath}" does not export a valid EveEval (or array of EveEvals) as its ` +
      `default export. Use defineEval() to create the eval.`,
  );
}

export async function discoverAndImportEvals(
  appRoot: string,
  evalIds?: readonly string[],
  evalsDir: string = join(appRoot, "evals"),
): Promise<EveEval[]> {
  const files = await discoverEvalFiles(appRoot, evalsDir);

  if (files.length === 0) {
    return [];
  }

  const filters = evalIds ?? [];
  const evaluations: EveEval[] = [];
  const sources = new Map<string, string>();

  for (const file of files) {
    for (const evaluation of await importEvalFile(evalsDir, file)) {
      const existing = sources.get(evaluation.id);
      if (existing !== undefined) {
        throw new Error(
          `Duplicate eval id "${evaluation.id}" derived from both "${existing}" and "${file}".`,
        );
      }
      sources.set(evaluation.id, file);

      if (matchesEvalFilter(evaluation.id, filters)) {
        evaluations.push(evaluation);
      }
    }
  }

  return evaluations;
}

export async function discoverEvalConfig(
  appRoot: string,
  evalsDir: string = join(appRoot, "evals"),
): Promise<EveEvalConfig> {
  const configPath = join(evalsDir, EVAL_CONFIG_FILE);
  const displayPath = relative(appRoot, configPath) || EVAL_CONFIG_FILE;

  try {
    await access(configPath);
  } catch (error) {
    if (isNoEntryError(error)) {
      throw new Error(
        `Missing required eval config at ${displayPath}. Create it with ` +
          "defineEvalConfig({}) (optionally `{ judge: { model } }` to set the default judge " +
          "model for `t.judge(...)` assertions).",
      );
    }
    throw error;
  }

  const module = (await loadAuthoredModuleNamespace(configPath)) as Record<string, unknown>;
  const exported = module.default;

  if (!isEveEvalConfig(exported)) {
    throw new Error(`Eval config "${displayPath}" must default-export a defineEvalConfig() value.`);
  }

  return exported;
}

function isEveEvalConfig(value: unknown): value is EveEvalConfig {
  return (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    (value as { _tag: unknown })._tag === "EveEvalConfig"
  );
}

function isEveEvalDefinition(value: unknown): value is EveEvalDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    "_tag" in value &&
    (value as { _tag: unknown })._tag === "EveEval"
  );
}

async function collectEvalFiles(dir: string, files: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const entryPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      await collectEvalFiles(entryPath, files);
    } else if (entry.isFile() && entry.name.endsWith(EVAL_FILE_SUFFIX)) {
      files.push(entryPath);
    }
  }
}

async function collectMisplacedEvalDirs(
  dir: string,
  appRoot: string,
  dirs: Set<string>,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      await collectMisplacedEvalDirs(join(dir, entry.name), appRoot, dirs);
    } else if (entry.isFile() && entry.name.endsWith(EVAL_FILE_SUFFIX)) {
      dirs.add(relative(appRoot, dir).split(/[\\/]/u).join("/"));
    }
  }
}

function isNoEntryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: string }).code === "ENOENT"
  );
}
