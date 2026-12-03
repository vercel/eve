import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { ensureScenarioEveTarballPath } from "#internal/testing/scenario-app.js";

import { DEPLOYED_SELF_MODIFICATION_CONFIG_PATH, renderSelfModificationConfig } from "./setup.js";

const runFile = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const temporaryRoots: string[] = [];

async function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ stderr: string; stdout: string }> {
  try {
    return await runFile(command, args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      shell: process.platform === "win32",
    });
  } catch (error) {
    const failure = error as { stderr?: unknown; stdout?: unknown };
    throw new Error(
      [
        `Command failed: ${command} ${args.join(" ")}`,
        `cwd: ${cwd}`,
        `stdout:\n${typeof failure.stdout === "string" ? failure.stdout : ""}`,
        `stderr:\n${typeof failure.stderr === "string" ? failure.stderr : ""}`,
      ].join("\n\n"),
      { cause: error },
    );
  }
}

async function writeAppFile(
  appRoot: string,
  relativePath: string,
  contents: string,
): Promise<void> {
  const path = join(appRoot, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}

describe("packed package consumption", () => {
  afterEach(async () => {
    await Promise.all(
      temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
    );
  });

  it("builds a fresh app using only installed tarball contents", async () => {
    await access(join(packageRoot, "dist/src/index.js"));
    await access(join(packageRoot, "dist/src/self-modification/config.js"));
    await access(join(packageRoot, "dist/src/self-modification/sandbox.js"));
    await access(join(packageRoot, "dist/src/self-modification/setup.js"));
    await access(join(packageRoot, "dist/src/self-modification/remote/extension.js"));
    await Promise.all([
      access(
        join(
          packageRoot,
          "dist/src/self-modification/extension/subagents/modify/skills/trace_analysis.js",
        ),
      ),
      access(
        join(
          packageRoot,
          "dist/src/self-modification/extension/subagents/modify/tools/search_registry.js",
        ),
      ),
      access(
        join(
          packageRoot,
          "dist/src/self-modification/extension/subagents/modify/tools/inspect_trace.js",
        ),
      ),
      access(
        join(
          packageRoot,
          "dist/src/self-modification/extension/subagents/modify/tools/inspect_trace_spans.js",
        ),
      ),
      access(
        join(
          packageRoot,
          "dist/src/self-modification/extension/subagents/modify/tools/search_traces.js",
        ),
      ),
    ]);
    await Promise.all([
      expect(
        access(join(packageRoot, "dist/src/self-modification/extension/skills/trace_analysis.js")),
      ).rejects.toMatchObject({ code: "ENOENT" }),
      expect(
        access(join(packageRoot, "dist/src/self-modification/extension/tools/inspect_trace.js")),
      ).rejects.toMatchObject({ code: "ENOENT" }),
    ]);

    const root = await mkdtemp(join(tmpdir(), "eve-self-modification-package-"));
    temporaryRoots.push(root);
    const appRoot = join(root, "app");
    await mkdir(appRoot, { recursive: true });

    const eveTarball = await ensureScenarioEveTarballPath();
    await writeAppFile(
      appRoot,
      "package.json",
      `${JSON.stringify(
        {
          name: "packed-self-modification-app",
          private: true,
          type: "module",
          scripts: { build: "eve build" },
          dependencies: {
            "@vercel/connect": "2.2.0",
            eve: `file:${eveTarball}`,
          },
        },
        null,
        2,
      )}\n`,
    );
    await writeAppFile(
      appRoot,
      "pnpm-workspace.yaml",
      `overrides:\n  eve: ${JSON.stringify(`file:${eveTarball}`)}\n`,
    );
    await writeAppFile(
      appRoot,
      "agent/agent.ts",
      'import { defineAgent } from "eve";\n\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    await writeAppFile(appRoot, "agent/instructions.md", "You are a test agent.\n");
    await writeAppFile(
      appRoot,
      DEPLOYED_SELF_MODIFICATION_CONFIG_PATH,
      renderSelfModificationConfig({
        branch: "main",
        channelNames: [],
        connector: "github/selfmod-acme-agent",
        directory: ".",
        repository: "github.com/acme/agent",
      }),
    );

    await run(
      "pnpm",
      ["install", "--ignore-scripts", "--no-frozen-lockfile", "--prefer-offline"],
      appRoot,
    );
    await run(
      "node",
      ["--input-type=module", "-e", 'await import("eve/extensions/code/sandbox")'],
      appRoot,
    );
    await writeAppFile(
      appRoot,
      "verify-development-extension.mjs",
      `import { defaultDevelopmentExtensions } from "./node_modules/eve/dist/src/compiler/development-extensions.js";
import { compileAgentManifest } from "./node_modules/eve/dist/src/compiler/normalize-manifest.js";
import { createAgentSourceManifest } from "./node_modules/eve/dist/src/discover/manifest.js";

const manifest = createAgentSourceManifest({ agentId: "packed-dev", agentRoot: "/virtual/agent", appRoot: "/virtual" });
const compiled = await compileAgentManifest(manifest, { developmentExtensions: defaultDevelopmentExtensions() });
const subagent = compiled.subagents.find((entry) => entry.name === "self__modify");
if (
  compiled.subagents.length !== 1 ||
  subagent === undefined ||
  !subagent.agent.tools.some((tool) => tool.name === "edit_file" && tool.sourceId.startsWith("eve:defaults:")) ||
  !subagent.agent.tools.some((tool) => tool.name === "search_registry" && !tool.sourceId.startsWith("eve:defaults:"))
) {
  throw new Error("Packed eve did not discover the bundled self-modification extension.");
}
`,
    );
    await run("node", ["verify-development-extension.mjs"], appRoot);
    await writeAppFile(
      appRoot,
      "verify-remote-extension.mjs",
      `import assert from "node:assert/strict";
import { discoverAgent } from "./node_modules/eve/dist/src/discover/discover-agent.js";
import { compileAgentManifest } from "./node_modules/eve/dist/src/compiler/normalize-manifest.js";

const discovered = await discoverAgent({ appRoot: process.cwd(), agentRoot: process.cwd() + "/agent" });
assert.deepEqual(discovered.diagnostics.filter((entry) => entry.severity === "error"), []);
const compiled = await compileAgentManifest(discovered.manifest);
assert.deepEqual(compiled.subagents.map((entry) => entry.name), ["self-modification-remote__modify"]);
const slugs = compiled.subagents[0].agent.definitions.filter((entry) => entry.kind === "tool").map((tool) => tool.slug);
assert.ok(slugs.includes("publish") && slugs.includes("registry_add"));
const authoredTools = compiled.subagents[0].agent.tools.filter((tool) => !tool.sourceId.startsWith("eve:defaults:")).map((tool) => tool.name);
for (const name of ["bash", "edit_file", "glob", "grep", "read_file", "write_file"]) {
  assert.ok(authoredTools.includes(name), "the remote subagent must replace the default " + name + " with its steered() wrapper");
}
`,
    );
    await run("node", ["verify-remote-extension.mjs"], appRoot);
    const build = await run("pnpm", ["exec", "eve", "build", "--skip-sandbox-prewarm"], appRoot);
    const output = `${build.stdout}\n${build.stderr}`;
    if (output.includes("Could not resolve '#shared/")) {
      throw new Error(
        `Packed eve leaked a package-private import into the application build:\n${output}`,
      );
    }
  }, 120_000);
});
