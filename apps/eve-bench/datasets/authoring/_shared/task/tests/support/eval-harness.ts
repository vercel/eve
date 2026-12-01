import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

export function setupEval(env: Record<string, string | undefined>, setup?: () => void) {
  // Stub configuration before modules load: an import may cache credentials on first evaluation.
  beforeEach(() => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    setup?.();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
}

// Each test grades one requirement independently for partial credit.
export function buildTest({
  cwd,
  scripts = ["typecheck", "build"],
}: { cwd?: string; scripts?: readonly string[] } = {}) {
  test("the project typechecks and builds", { timeout: 600_000 }, () => {
    for (const script of scripts) npm(["run", script], cwd === undefined ? {} : { cwd });
  });
}

export function npm(
  args: string[],
  {
    timeout = 280_000,
    ...options
  }: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) {
  return execFileSync("npm", args, { ...options, stdio: "pipe", timeout });
}

export function localBuildEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  for (const name of ["VERCEL", "VERCEL_OIDC_TOKEN", "VERCEL_TOKEN"]) delete env[name];
  return env;
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded files are untyped.
export function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function sourceFilesUnder(root: string, pattern: RegExp): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

export function projectEval(projectRoot: string, sourcePattern = /\.ts$/) {
  const agentRoot = `${projectRoot}/agent`;
  return {
    agentRoot,
    projectPackageJson: (): {
      dependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    } => readJson(`${projectRoot}/package.json`),
    instructionsSource: () => {
      for (const name of ["instructions.md", "instructions.ts"]) {
        const path = `${agentRoot}/${name}`;
        if (existsSync(path)) return readFileSync(path, "utf8");
      }
      throw new Error("The agent has no root instructions.");
    },
    sourceFiles: (directory: string, pattern = sourcePattern) =>
      sourceFilesUnder(`${agentRoot}/${directory}`, pattern),
  };
}

/** A module's source plus the project files it imports, so re-exports count. */
export function sourceResolver(nextRoot?: string) {
  const imports =
    nextRoot === undefined
      ? /from\s+["'](\.{1,2}\/[^"']+)["']/g
      : /from\s+["']((?:\.{1,2}|@)\/[^"']+)["']/g;
  return function resolvedSource(path: string, seen = new Set<string>()): string {
    if (seen.has(path) || !existsSync(path)) return "";
    seen.add(path);
    const source = readFileSync(path, "utf8");
    const imported = [...source.matchAll(imports)].map((match) => {
      const specifier = match[1]!.replace(/\.js$/, "");
      if (nextRoot === undefined) {
        const base = join(dirname(path), specifier);
        return [base, `${base}.ts`, join(base, "index.ts")].find(
          (candidate) => existsSync(candidate) && candidate.endsWith(".ts"),
        );
      }
      // `@/` is the usual Next.js alias for the app root.
      const base = specifier.startsWith("@/")
        ? join(nextRoot, specifier.slice(2))
        : join(dirname(path), specifier);
      return [base, ...[".ts", ".tsx", "/index.ts", "/index.tsx"].map((suffix) => base + suffix)]
        .filter((candidate) => /\.tsx?$/.test(candidate))
        .find(existsSync);
    });
    return [source, ...imported.map((file) => (file ? resolvedSource(file, seen) : ""))].join("\n");
  };
}

function isSlackChannel(file: string) {
  return /slackChannel\s*\(/.test(readFileSync(file, "utf8"));
}

export function expectSlackChannelSource(files: string[]): string {
  const [channel, ...rest] = files.filter(isSlackChannel);
  expect(rest).toHaveLength(0);
  expect(channel).toBeDefined();
  const source = readFileSync(channel!, "utf8");
  expect(source).toMatch(/from\s+["']eve\/channels\/slack["']/);
  return source;
}

export function slackChannelFile(files: string[]): string {
  const file = files.find(isSlackChannel);
  if (file === undefined) throw new Error("The agent has no Slack channel.");
  return file;
}

export function moduleUrl(path: string): string {
  return pathToFileURL(resolve(path)).href;
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
export async function load(path: string): Promise<any> {
  return (await import(moduleUrl(path))).default;
}

/** Imports an `eve` entry point as the authored modules resolve it, sharing their module instance. */
// oxlint-disable-next-line typescript/no-explicit-any -- eve's types aren't installed at the root.
export async function importProjectEve(
  subpath: string,
  eveRoot = "node_modules/eve",
): Promise<any> {
  const target = readJson(`${eveRoot}/package.json`).exports[subpath];
  return import(pathToFileURL(resolve(eveRoot, target.import ?? target.default)).href);
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded channels are untyped.
export function postRoute(channel: any, path: string) {
  return channel?.routes?.find(
    (candidate: { method?: string; path?: string }) =>
      candidate.method === "POST" && candidate.path === path,
  );
}

/** Standard Schema, Zod, or plain JSON Schema (which eve does not validate here). */
// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
export async function parseInput(
  tool: any,
  input: unknown,
): Promise<{ success: boolean; data?: any }> {
  const standard = tool.inputSchema?.["~standard"];
  if (typeof standard?.validate === "function") {
    const result = await standard.validate(input);
    return result.issues ? { success: false } : { success: true, data: result.value };
  }
  if (typeof tool.inputSchema?.safeParse === "function") return tool.inputSchema.safeParse(input);
  return { success: true, data: input };
}

export function requiresApproval(decision: unknown): boolean {
  if (decision === true || decision === "user-approval") return true;
  return (
    typeof decision === "object" &&
    decision !== null &&
    "type" in decision &&
    decision.type === "user-approval"
  );
}

export async function readRequest(input: unknown, init?: RequestInit) {
  const { url, method, headers, body } = new Request(input as RequestInfo, init);
  return { url, method, headers, body: body === null ? "" : await new Response(body).text() };
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
export function approvalRequest(tool: any) {
  return typeof tool.approval === "function" ? tool.approval : tool.approval?.request;
}

export async function equalsCases<Args extends unknown[], Value>(
  probe: (...args: Args) => Value | Promise<Value>,
  cases: readonly [args: Args, expected: Value, label?: string][],
) {
  for (const [args, expected, label] of cases) expect(await probe(...args), label).toBe(expected);
}
