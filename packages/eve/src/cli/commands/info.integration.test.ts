import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";

import { type ApplicationInfoJson, printApplicationInfo } from "./info.js";

const createAppRoot = useTemporaryAppRoots();

interface CapturedOutput {
  readonly errors: string[];
  readonly logs: string[];
}

function createLogger(): {
  readonly logger: { error(message: string): void; log(message: string): void };
  readonly output: CapturedOutput;
} {
  const errors: string[] = [];
  const logs: string[] = [];
  return {
    logger: {
      error: (message) => errors.push(message),
      log: (message) => logs.push(message),
    },
    output: { errors, logs },
  };
}

async function runInfoJson(appRoot: string): Promise<{
  readonly exitCode: typeof process.exitCode;
  readonly json: ApplicationInfoJson;
  readonly output: CapturedOutput;
}> {
  process.exitCode = undefined;
  const { logger, output } = createLogger();
  await printApplicationInfo(logger, appRoot, { json: true });
  expect(output.logs).toHaveLength(1);
  return {
    exitCode: process.exitCode,
    json: JSON.parse(output.logs[0]!) as ApplicationInfoJson,
    output,
  };
}

describe("printApplicationInfo", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("emits failed JSON and refreshes diagnostics when an authored tool fails validation", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-info-json-bad-tool-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "You are a helpful assistant.\n",
      },
    });

    const baseline = await runInfoJson(appRoot);
    expect(baseline.exitCode).toBeUndefined();
    expect(baseline.json).toMatchObject({
      agentRoot,
      diagnostics: { errors: 0, warnings: 0 },
      layout: "nested",
      status: "ready",
    });

    const diagnosticsPath = baseline.json.artifacts!.diagnostics;
    const metadataPath = baseline.json.artifacts!.metadata;
    const baselineDiagnostics = await readFile(diagnosticsPath, "utf8");
    expect(JSON.parse(baselineDiagnostics)).toMatchObject({
      diagnostics: [],
      kind: "eve-compiler-diagnostics",
      summary: { errors: 0, warnings: 0 },
      version: 2,
    });

    const badToolPath = join(agentRoot, "tools", "bad_one.ts");
    await mkdir(join(agentRoot, "tools"), { recursive: true });
    await writeFile(badToolPath, "export default {};\n");

    const failed = await runInfoJson(appRoot);
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({
      agentRoot,
      appRoot,
      diagnostics: { errors: 1, warnings: 0 },
      layout: "nested",
      model: null,
      status: "failed",
      tools: [],
    });
    expect(failed.json.artifacts?.diagnostics).toBe(diagnosticsPath);
    expect(failed.output.errors.join("\n")).toContain(
      'Expected the tool export "default" from "tools/bad_one.ts" to match the public eve shape.',
    );

    const failedDiagnosticsText = await readFile(diagnosticsPath, "utf8");
    expect(failedDiagnosticsText).not.toBe(baselineDiagnostics);
    expect(JSON.parse(failedDiagnosticsText)).toMatchObject({
      diagnostics: [
        {
          code: "compile/module-load-failed",
          message:
            'Expected the tool export "default" from "tools/bad_one.ts" to match the public eve shape.',
          severity: "error",
          sources: [
            {
              logicalPath: "tools/bad_one.ts",
              nodeId: "__root__",
              sourceId: "tools/bad_one.ts",
              sourcePath: badToolPath,
            },
          ],
        },
      ],
      kind: "eve-compiler-diagnostics",
      summary: { errors: 1, warnings: 0 },
      version: 2,
    });
    await expect(access(metadataPath)).rejects.toMatchObject({ code: "ENOENT" });

    process.exitCode = undefined;
    const human = createLogger();
    await printApplicationInfo(human.logger, appRoot);
    expect(process.exitCode).toBe(1);
    expect(human.output.logs.join("\n")).toContain("failed");
    expect(human.output.logs.join("\n")).toContain("1 error, 0 warnings");
    expect(human.output.logs.join("\n")).toContain(
      'Expected the tool export "default" from "tools/bad_one.ts" to match the public eve shape.',
    );

    await rm(badToolPath);
    const restored = await runInfoJson(appRoot);
    expect(restored.exitCode).toBeUndefined();
    expect(restored.json).toMatchObject({
      diagnostics: { errors: 0, warnings: 0 },
      model: "openai/gpt-5.4",
      status: "ready",
    });
    expect(JSON.parse(await readFile(diagnosticsPath, "utf8"))).toMatchObject({
      diagnostics: [],
      summary: { errors: 0, warnings: 0 },
    });
    await expect(access(metadataPath)).resolves.toBeUndefined();

    await writeFile(join(agentRoot, "sandbox.ts"), "");
    await mkdir(join(agentRoot, "sandbox"), { recursive: true });
    const collision = await runInfoJson(appRoot);
    expect(collision.exitCode).toBeUndefined();
    expect(collision.output.errors).toEqual([]);
    expect(collision.json).toMatchObject({
      diagnostics: { errors: 1, warnings: 0 },
      status: "failed",
    });
    expect(JSON.parse(await readFile(diagnosticsPath, "utf8"))).toMatchObject({
      diagnostics: [expect.objectContaining({ code: "discover/module-slot-collision" })],
      summary: { errors: 1, warnings: 0 },
    });
  });

  it("emits failed JSON and refreshes diagnostics when an authored config fails to load", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-info-json-bad-config-", {
      files: {
        "agent/agent.ts": "export default {\n",
        "agent/instructions.md": "You are a helpful assistant.\n",
      },
    });

    const failed = await runInfoJson(appRoot);
    expect(failed.exitCode).toBe(1);
    expect(failed.json).toMatchObject({
      agentRoot,
      diagnostics: { errors: 1, warnings: 0 },
      model: null,
      status: "failed",
    });
    expect(failed.output.errors).toHaveLength(1);
    expect(failed.output.errors[0]).toContain("agent.ts");

    const diagnostics = JSON.parse(await readFile(failed.json.artifacts!.diagnostics, "utf8"));
    expect(diagnostics).toMatchObject({
      diagnostics: [
        {
          code: "compile/module-load-failed",
          severity: "error",
          sources: [
            expect.objectContaining({
              logicalPath: "agent.ts",
              nodeId: "__root__",
              sourceId: "agent.ts",
            }),
          ],
        },
      ],
      summary: { errors: 1, warnings: 0 },
    });
  });
});
