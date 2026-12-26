import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { JustBashSandbox, type JustBashEnvironmentOptions } from "#sandbox/providers/just-bash.js";
import { executeReadFileOnSandbox } from "#sandbox/runtime/read-file.js";
import { resolveSandboxSkillWritePath } from "#sandbox/skill-paths.js";

const createScratchDirectory = useTemporaryDirectories();

const GOLDEN_SESSION_ROOT = "just-bash/sessions/e87bbba07bceb2ae5b77ad77";

class QueryCommand {
  readonly name = "query";
  readonly client = new Map([["primary", "db.internal"]]);
  readonly since = new Date(0);
  async execute() {
    return { exitCode: 0, stderr: "", stdout: "" };
  }
}

function createProvider(options?: JustBashEnvironmentOptions) {
  return createSandboxEnvironmentHarness(JustBashSandbox.environment(options));
}

describe("just-bash persisted identities", () => {
  it("keeps custom commands and the filesystem out of the template key", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-template-keys-");

    const plain = await createProvider().prepare({ appRoot });
    const customized = await createProvider({
      experimental: {
        customCommands: [new QueryCommand()],
        filesystem: ({ defaultFilesystem }) => defaultFilesystem,
      },
    }).prepare({ appRoot });

    expect(customized).toEqual(plain);
  });

  it("keys templates by enabled interpreters and keeps the default key", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-interpreter-keys-");

    const plain = await createProvider().prepare({ appRoot });
    const disabled = await createProvider({ javascript: false, python: false }).prepare({
      appRoot,
    });
    const python = await createProvider({ python: true }).prepare({ appRoot });
    const javascript = await createProvider({ javascript: true }).prepare({ appRoot });

    expect(disabled).toEqual(plain);
    expect(
      new Set([plain, python, javascript].map((artifact) => JSON.stringify(artifact))).size,
    ).toBe(3);
  });

  it("records the same session root and state as earlier releases", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-session-state-");
    const provider = createProvider();
    await provider.prepare({ appRoot });

    const { state } = await provider.start({ appRoot, sandboxName: "session_golden" });

    expect(state).toEqual({ rootPath: join(appRoot, GOLDEN_SESSION_ROOT), version: 2 });
  });

  it("opens a template and resumes a session that an earlier release wrote", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-earlier-release-");
    const templateKey = "81d1596e5801b5002c9c98f1";
    const templateRoot = join(appRoot, "just-bash/templates", templateKey);
    await mkdir(join(templateRoot, "fs/workspace"), { recursive: true });
    await writeFile(join(templateRoot, "fs/workspace/notes.txt"), "from the template\n");
    await writeFile(
      join(templateRoot, "metadata.json"),
      `${JSON.stringify({ env: { GREETING: "hello" }, version: 1 }, null, 2)}\n`,
    );
    const sessionRoot = join(appRoot, GOLDEN_SESSION_ROOT);
    await mkdir(join(sessionRoot, "fs/workspace"), { recursive: true });
    await writeFile(join(sessionRoot, "fs/workspace/kept.txt"), "kept\n");
    const provider = createProvider();

    const started = await provider.openSession({
      appRoot,
      prepared: { templateKey },
      sandboxName: "session_new",
    });
    await expect(
      started.sandbox.run({ command: 'cat notes.txt && echo "$GREETING"' }),
    ).resolves.toMatchObject({ exitCode: 0, stdout: "from the template\nhello\n" });

    const resumed = await provider.openSession({
      appRoot,
      existing: { rootPath: sessionRoot, version: 2 },
      prepared: { templateKey },
      sandboxName: "session_golden",
    });
    await expect(resumed.sandbox.readTextFile({ path: "kept.txt" })).resolves.toBe("kept\n");
  });

  it("reads skill reference files at the announced $EVE_SKILLS_DIR path in both bash and read_file", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-skills-parity-");
    const provider = createProvider();
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_skills" });

    const writePath = await resolveSandboxSkillWritePath({
      name: "demo",
      relativePath: "references/x.md",
      sandbox: opened.sandbox,
    });
    expect(writePath).toBe("/workspace/skills/demo/references/x.md");
    await opened.sandbox.writeTextFile({ content: "reference body\n", path: writePath });

    const announced = "$EVE_SKILLS_DIR/demo/references/x.md";
    const viaBash = await opened.sandbox.run({ command: `cat "${announced}"` });
    const viaReadFile = await executeReadFileOnSandbox(opened.sandbox, { filePath: announced });

    expect(viaBash).toMatchObject({ exitCode: 0, stderr: "", stdout: "reference body\n" });
    expect(viaReadFile).toMatchObject({
      content: "1: reference body",
      path: "/workspace/skills/demo/references/x.md",
      totalLines: 1,
      truncated: false,
    });
  });
});
