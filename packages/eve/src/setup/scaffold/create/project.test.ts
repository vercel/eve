import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { agentTemplateFiles, byokProviderEnvVar, modelProviderSlug } from "./project.js";

const EVE_SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WEB_TEMPLATE_FILE = resolve(EVE_SRC_ROOT, "setup/scaffold/create/web-template.ts");
const STATIC_IMPORT_SPECIFIER_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;

function resolveLocalTsPath(fromFile: string, specifier: string): string | undefined {
  let candidateBase: string;
  if (specifier.startsWith("#")) {
    candidateBase = resolve(EVE_SRC_ROOT, specifier.slice(1));
  } else if (specifier.startsWith(".")) {
    candidateBase = resolve(dirname(fromFile), specifier);
  } else {
    return undefined;
  }
  const withoutJs = candidateBase.endsWith(".js") ? candidateBase.slice(0, -3) : candidateBase;
  for (const candidate of [`${withoutJs}.ts`, `${withoutJs}.tsx`, resolve(withoutJs, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function collectStaticImportGraph(entryFile: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const source = readFileSync(current, "utf8");
    for (const match of source.matchAll(STATIC_IMPORT_SPECIFIER_RE)) {
      const next = resolveLocalTsPath(current, match[1]!);
      if (next !== undefined && !visited.has(next)) {
        queue.push(next);
      }
    }
  }
  return visited;
}

describe("agent templates", () => {
  it("authors a ChatGPT subscription model with the stable API", async () => {
    const files = await agentTemplateFiles("chatgpt/gpt-5.6-sol");
    expect(files["agent/agent.ts"]).toContain('model: chatgpt("gpt-5.6-sol")');
    expect(files["agent/agent.ts"]).toContain('import { chatgpt } from "eve/models/openai"');
  });
});

describe("byok provider derivation", () => {
  it("derives the provider slug from the model id prefix", () => {
    expect(modelProviderSlug("anthropic/claude-sonnet-5")).toBe("anthropic");
    expect(modelProviderSlug("openai/gpt-5.5")).toBe("openai");
  });

  it("falls back to anthropic for an id without a provider prefix", () => {
    expect(modelProviderSlug("")).toBe("anthropic");
    expect(modelProviderSlug("/model-only")).toBe("anthropic");
  });

  it("derives the env var name, uppercased with non-alphanumerics folded", () => {
    expect(byokProviderEnvVar("anthropic/claude-sonnet-5")).toBe("ANTHROPIC_API_KEY");
    expect(byokProviderEnvVar("some-lab/model")).toBe("SOME_LAB_API_KEY");
    expect(byokProviderEnvVar("meta.llama/model")).toBe("META_LLAMA_API_KEY");
  });

  it("keeps generated source valid for hostile provider prefixes", () => {
    expect(modelProviderSlug('we"ird lab/model')).toBe("weirdlab");
    expect(byokProviderEnvVar("01ai/model")).toBe("_01AI_API_KEY");
  });
});

describe("web-template static reachability", () => {
  it.each([
    "setup/scaffold/create/project-meta.ts",
    "setup/scaffold/index.ts",
    "setup/state.ts",
    "cli/commands/link.ts",
    "cli/commands/deploy.ts",
    "cli/commands/preconditions.ts",
  ])("%s does not statically pull web-template.ts", (relativeEntry) => {
    const reachable = collectStaticImportGraph(resolve(EVE_SRC_ROOT, relativeEntry));
    expect(reachable.has(WEB_TEMPLATE_FILE)).toBe(false);
  });
});
