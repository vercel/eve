import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  packageInstallResult,
  packageProcessResult,
} from "#testing/process-cli/package-process.js";

import { runInitCommand, type InitCommandDependencies } from "./init.js";
import {
  extractGitHubTemplateTarball,
  parseTemplateSource,
  scaffoldTemplateProject,
} from "./init-template.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eve-init-template-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface TarEntrySpec {
  readonly content?: string;
  readonly name: string;
  readonly typeflag?: "0" | "2" | "5";
}

function tarHeader(name: string, size: number, typeflag: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(typeflag, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let total = Buffer.byteLength(body) + String(Buffer.byteLength(body)).length;
  while (String(total).length + Buffer.byteLength(body) !== total) {
    total = String(total).length + Buffer.byteLength(body);
  }
  return Buffer.from(`${total}${body}`, "utf8");
}

function buildTarGz(entries: readonly TarEntrySpec[]): Uint8Array {
  const blocks: Buffer[] = [];
  const pad = (buf: Buffer) => {
    const remainder = buf.byteLength % 512;
    return remainder === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - remainder)]);
  };

  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? "", "utf8");
    const typeflag = entry.typeflag ?? "0";
    if (Buffer.byteLength(entry.name) > 99) {
      const pax = paxRecord("path", entry.name);
      blocks.push(tarHeader("PaxHeaders/long", pax.byteLength, "x"), pad(pax));
      blocks.push(tarHeader(entry.name.slice(0, 99), content.byteLength, typeflag));
    } else {
      blocks.push(tarHeader(entry.name, content.byteLength, typeflag));
    }
    if (content.byteLength > 0) {
      blocks.push(pad(content));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

describe("extractGitHubTemplateTarball & scaffoldTemplateProject", () => {
  it("extracts a monorepo template subfolder including PAX long paths and sets package name", async () => {
    const root = await makeTempDir();
    const targetPath = join(root, "my-support-agent");
    const longRelativePath =
      "apps/web/components/ai-elements/very-long-nested-directory-for-pax-header-coverage/conversation.tsx";
    const tarball = buildTarGz([
      {
        name: "eve-main/apps/templates/eve-support-agent-template/package.json",
        content: JSON.stringify({ name: "eve-support-agent-template", private: true }, null, 2),
      },
      {
        name: "eve-main/apps/templates/eve-support-agent-template/agent/agent.ts",
        content: 'export default { model: "anthropic/claude-sonnet-5" };\n',
      },
      {
        name: `eve-main/apps/templates/eve-support-agent-template/${longRelativePath}`,
        content: "export const Conversation = () => null;\n",
      },
      {
        name: "eve-main/apps/templates/other-template/README.md",
        content: "should not be extracted",
      },
    ]);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(tarball, { status: 200 }));
    await scaffoldTemplateProject({
      createInPlace: false,
      fetchImpl: fetchMock,
      overwriteExisting: false,
      projectName: "my-support-agent",
      projectPath: targetPath,
      template: "eve-support-agent-template",
    });

    const manifest = JSON.parse(await readFile(join(targetPath, "package.json"), "utf8")) as {
      name: string;
    };
    expect(manifest.name).toBe("my-support-agent");
    expect(await readFile(join(targetPath, "agent/agent.ts"), "utf8")).toContain("claude-sonnet-5");
    expect(await readFile(join(targetPath, longRelativePath), "utf8")).toContain("Conversation");
  });

  it("rejects symlink entries and path traversal inside archives", async () => {
    const root = await makeTempDir();
    const source = parseTemplateSource("acme/demo");

    const symlinkTar = buildTarGz([{ name: "demo-HEAD/link", typeflag: "2" }]);
    await expect(
      extractGitHubTemplateTarball(symlinkTar, source, join(root, "symlink")),
    ).rejects.toThrow(/unsupported link entry/i);

    const traversalTar = buildTarGz([{ name: "demo-HEAD/../escape.txt", content: "nope" }]);
    await expect(
      extractGitHubTemplateTarball(traversalTar, source, join(root, "traversal")),
    ).rejects.toThrow(/Unsafe path/i);
  });

  it("throws when the requested official template subfolder is missing", async () => {
    const root = await makeTempDir();
    const tarball = buildTarGz([
      { name: "eve-main/apps/templates/other/package.json", content: "{}" },
    ]);
    await expect(
      extractGitHubTemplateTarball(
        tarball,
        parseTemplateSource("nonexistent-template"),
        join(root, "out"),
      ),
    ).rejects.toThrow(/was not found/i);
  });
});

describe("runInitCommand --template", () => {
  function baseDeps(overrides: Partial<InitCommandDependencies> = {}): InitCommandDependencies {
    return {
      addAgentToProject: vi.fn(),
      detectDefaultPackageManager: vi.fn().mockResolvedValue("npm"),
      detectInvokingPackageManager: vi.fn().mockReturnValue(undefined),
      detectPackageManager: vi.fn().mockResolvedValue({ kind: "pnpm", source: "lockfile" }),
      ensureChannel: vi.fn(),
      hasInteractiveTerminal: vi.fn().mockReturnValue(false),
      isCodingAgentLaunch: vi.fn().mockResolvedValue(false),
      now: vi.fn().mockReturnValue(0),
      runPackageManagerInstall: vi.fn().mockResolvedValue(packageInstallResult()),
      scaffoldBaseProject: vi.fn(),
      scaffoldTemplateProject: vi.fn().mockImplementation(async (input) => ({
        projectPath: input.projectPath,
        source: parseTemplateSource(input.template),
      })),
      spawnPackageManager: vi.fn().mockResolvedValue(packageProcessResult()),
      startGitInitialization: vi.fn().mockReturnValue({
        commit: vi.fn().mockResolvedValue({ kind: "initialized" }),
        settled: vi.fn().mockResolvedValue(undefined),
      }),
      startInitOnboarding: vi.fn().mockResolvedValue(undefined),
      validateModelSlug: vi.fn().mockResolvedValue(null),
      ...overrides,
    };
  }

  it("rejects incompatible flags with --template", async () => {
    const root = await makeTempDir();
    const logger = { error: vi.fn(), log: vi.fn() };
    await expect(
      runInitCommand(
        logger,
        root,
        "my-agent",
        { model: "openai/gpt-5", nonInteractive: true, template: "eve-support-agent-template" },
        baseDeps(),
      ),
    ).rejects.toThrow(/Cannot combine --template with --model/);
  });

  it("rejects --template in an existing non-eve project directory", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "existing-app" }), "utf8");
    const logger = { error: vi.fn(), log: vi.fn() };
    await expect(
      runInitCommand(
        logger,
        root,
        ".",
        { nonInteractive: true, template: "eve-support-agent-template" },
        baseDeps(),
      ),
    ).rejects.toThrow(/Cannot use --template in existing project/);
  });

  it("scaffolds from a template and installs using the template's detected package manager", async () => {
    const root = await makeTempDir();
    const logger = { error: vi.fn(), log: vi.fn() };
    const deps = baseDeps();

    await runInitCommand(
      logger,
      root,
      "support-bot",
      { nonInteractive: true, template: "eve-support-agent-template" },
      deps,
    );

    expect(deps.scaffoldTemplateProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectName: "support-bot",
        projectPath: join(root, "support-bot"),
        template: "eve-support-agent-template",
      }),
    );
    expect(deps.scaffoldBaseProject).not.toHaveBeenCalled();
    expect(deps.runPackageManagerInstall).toHaveBeenCalledWith(
      "pnpm",
      join(root, "support-bot"),
      expect.objectContaining({ skipPeerDependencyResolution: false }),
    );
  });
});
