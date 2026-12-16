import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ToolDefinition, WorkflowTaskToolDefinition } from "eve/tools";

import type extensionType from "../../extension/extension.ts";
import type * as slackType from "../../extension/lib/slack.ts";
import type * as storageType from "../../extension/lib/storage/index.ts";
import type * as vercelType from "../../extension/lib/storage/vercel-blob.ts";
import type * as T from "../../extension/lib/types.ts";
import { createAsyncVideoModel, createImageModel } from "../helpers.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);
const EVE_ROOT = dirname(req.resolve("eve/package.json"));
const TSC_BIN = join(dirname(req.resolve("typescript/package.json")), "bin/tsc");
const rf = (rel: string) => readFile(join(ROOT, rel), "utf8");
const imp = <TMod>(rel: string) => import(new URL(rel, import.meta.url).href) as Promise<TMod>;

const distIndex = await imp<{ default: typeof extensionType; video: typeof extensionType }>(
  "../../dist/index.mjs",
);
const distTools = await imp<{
  generate: WorkflowTaskToolDefinition<
    T.GenerateVideoToolInput,
    T.GenerateVideoToolProgress | T.GenerateVideoToolOutput
  >;
  keyframe: ToolDefinition<T.GenerateKeyframeToolInput, T.GenerateKeyframeToolOutput>;
  inspect: ToolDefinition<T.InspectVideoToolInput, T.InspectVideoToolOutput>;
  publish: ToolDefinition<T.PublishVideoToolInput, T.PublishVideoToolOutput>;
  list: ToolDefinition<T.ListVideosToolInput, T.ListVideosToolOutput>;
  models: ToolDefinition<T.ListModelsToolInput, T.ListModelsToolOutput>;
}>("../../dist/tools/index.mjs");
const distTypes = await imp<Record<string, unknown>>("../../dist/extension/lib/types.mjs");
const distStorage = await imp<typeof storageType>("../../dist/extension/lib/storage/index.mjs");
const distVercel = await imp<typeof vercelType>("../../dist/extension/lib/storage/vercel-blob.mjs");
const distSlack = await imp<typeof slackType>("../../dist/extension/lib/slack.mjs");

afterEach(() => {
  distIndex.video({});
});

describe("@eve/video built package and consumer eve build", () => {
  test("ships manifest, instructions, skill, NOTICE, 6 dist entries, 6 tools, and validates mount config", async () => {
    const manifest = JSON.parse(await rf("dist/extension/_manifest.json")) as Record<
      string,
      unknown
    >;
    assert.equal(manifest.kind, "eve-extension");
    assert.equal(typeof manifest.formatVersion, "number");
    assert.equal(typeof manifest.builtWithEve, "string");

    const pkg = JSON.parse(await rf("package.json")) as {
      exports: Record<string, { types?: string; default?: string } | string>;
    };
    for (const sub of [".", "./tools", "./types", "./storage", "./vercel", "./slack"]) {
      const entry = pkg.exports[sub];
      assert.equal(typeof entry, "object", `missing export ${sub}`);
      if (typeof entry !== "object") assert.fail();
      assert.equal(typeof entry.default, "string", `missing default export for ${sub}`);
      assert.equal(typeof entry.types, "string", `missing types export for ${sub}`);
      assert.equal((await stat(join(ROOT, entry.default!))).isFile(), true);
      assert.equal((await stat(join(ROOT, entry.types!))).isFile(), true);
    }

    assert.equal(typeof distTypes, "object");
    const instructions = await rf("dist/extension/instructions.md");
    assert.match(
      instructions,
      /video `generate` tool.*`keyframe`.*`inspect`.*`publish`.*`list`.*`models`/,
    );
    assert.match(
      await rf("dist/extension/instructions/model.mjs"),
      /formatConfiguredModelGuidance/,
    );
    const skill = await rf("dist/extension/skills/video-production/SKILL.md");
    assert.match(skill, /^---\r?\nname: video-production\r?\n/);
    assert.match(await rf("NOTICE"), /Vercel/);
    assert.match(await rf("dist/extension/tools/generate.mjs"), /["']use workflow["']/);

    assert.equal(distIndex.default, distIndex.video);
    const fastVideo = createAsyncVideoModel({ modelId: "p/fast" }).model;
    const mockImage = createImageModel({ modelId: "p/img" }).model;
    const validConfigs: readonly T.VideoExtensionConfig[] = [
      { storage: distStorage.inMemory(), poll: { intervalMs: 100 } },
      { models: ["bytedance/seedance-2.5", fastVideo], imageModel: "google/imagen-4" },
      {
        models: { draft: "spacexai/grok-imagine-video-1.5-lite", hero: fastVideo },
        imageModel: mockImage,
      },
      { imageModel: false },
      { modelFilter: { zdr: true } },
      {
        modelFilter: {
          zdr: "some",
          noTraining: "all",
          providers: ["google", "spacexai"],
          excludeProviders: ["bytedance"],
          filter: (m) => m.type === "video",
        },
      },
      { modelFilter: (m) => m.zdr === "all" },
    ];
    for (const cfg of validConfigs) {
      const mounted = distIndex.video(cfg);
      assert.equal(Reflect.get(mounted, Symbol.for("eve.mounted-extension")), true);
    }

    assert.equal(typeof distTools.generate.task, "function");
    assert.equal(typeof distTools.keyframe.execute, "function");
    assert.equal(typeof distTools.inspect.execute, "function");
    assert.equal(typeof distTools.publish.execute, "function");
    assert.equal(typeof distTools.list.execute, "function");
    assert.equal(typeof distTools.models.execute, "function");
    assert.equal(typeof distStorage.localDisk, "function");
    assert.equal(typeof distVercel.vercelBlob, "function");
    assert.equal(typeof distSlack.slackVideoRenderer, "function");
    assert.equal(typeof distSlack.slackVideoRenderer().events?.["call.settled"], "function");
    assert.throws(() => distVercel.vercelBlob({ prefix: "   " }), TypeError);

    const badConfigs: readonly [Record<string, unknown>, RegExp][] = [
      [{ storage: {} }, /storage:/],
      [{ model: { specificationVersion: "v4", provider: "p", modelId: "m" } }, /model:/],
      [{ models: [] }, /models:/],
      [{ models: [""] }, /models(?:\.[^:]*?)?:/],
      [
        { models: { draft: { specificationVersion: "v4", provider: "p", modelId: "m" } } },
        /models(?:\.[^:]*?)?:/,
      ],
      [{ models: { "": "spacexai/grok-imagine-video" } }, /models(?:\.[^:]*?)?:/],
      [{ imageModel: "" }, /imageModel:/],
      [{ imageModel: true }, /imageModel:/],
      [{ imageModel: { specificationVersion: "v4", provider: "p", modelId: "m" } }, /imageModel:/],
      [{ modelFilter: "google" }, /modelFilter(?:\.[^:]*?)?:/],
      [{ modelFilter: { zdr: "yes" } }, /modelFilter(?:\.[^:]*?)?:/],
      [{ modelFilter: { zrd: true } }, /modelFilter(?:\.[^:]*?)?:/],
      [{ modelFilter: { providers: [""] } }, /modelFilter(?:\.[^:]*?)?:/],
      [{ modelFilter: { filter: "not-a-fn" } }, /modelFilter(?:\.[^:]*?)?:/],
      [{ poll: { intervalMs: 0 } }, /poll\.intervalMs:/],
      [{ poll: { timeoutMs: 50 } }, /poll\.timeoutMs:/],
      [{ webhook: "always" }, /webhook:/],
    ];
    for (const [cfg, re] of badConfigs) assert.throws(() => distIndex.video(cfg as never), re);
  });

  test("compiles cleanly in a consumer eve build with vercelBlob() storage and @eve/video/types", async () => {
    const dir = await mkdtemp(join(ROOT, ".tmp-test-"));
    try {
      await mkdir(join(dir, "agent/extensions"), { recursive: true });
      await mkdir(join(dir, "node_modules/@eve"), { recursive: true });
      await symlink(EVE_ROOT, join(dir, "node_modules/eve"), "junction");
      await symlink(ROOT, join(dir, "node_modules/@eve/video"), "junction");
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "consumer",
          private: true,
          type: "module",
          dependencies: { eve: "*", "@eve/video": "*" },
        }),
      );
      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2023",
            module: "esnext",
            moduleResolution: "bundler",
            strict: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ["agent/**/*.ts"],
        }),
      );
      await writeFile(
        join(dir, "agent/agent.ts"),
        'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
      );
      await writeFile(join(dir, "agent/instructions.md"), "Video assistant.\n");
      await writeFile(
        join(dir, "agent/extensions/video.ts"),
        [
          'import video from "@eve/video";',
          "import type {",
          "  CatalogModelInfo,",
          "  GenerateKeyframeToolInput,",
          "  GenerateVideoToolInput,",
          "  InspectVideoToolInput,",
          "  ListModelsToolInput,",
          "  ListModelsToolOutput,",
          "  ListVideosToolInput,",
          "  ModelComplianceLevel,",
          "  PublishVideoToolInput,",
          "  SessionMediaAsset,",
          "  VideoExtensionConfig,",
          "  VideoModelFilter,",
          "  VideoModelFilterInput,",
          "  VideoOperation,",
          '} from "@eve/video/types";',
          'import { vercelBlob } from "@eve/video/vercel";',
          "",
          "const config: VideoExtensionConfig = {",
          "  storage: vercelBlob(),",
          '  gateway: { apiKey: "test-key" },',
          "  modelFilter: { zdr: true },",
          '  models: { draft: "spacexai/grok-imagine-video-1.5-lite", hero: "bytedance/seedance-2.5" },',
          '  imageModel: "spacexai/grok-imagine-image-2.0",',
          "};",
          "export type ConsumerCheck = [",
          "  CatalogModelInfo,",
          "  GenerateVideoToolInput,",
          "  GenerateKeyframeToolInput,",
          "  InspectVideoToolInput,",
          "  ListModelsToolInput,",
          "  ListModelsToolOutput,",
          "  PublishVideoToolInput,",
          "  ListVideosToolInput,",
          "  ModelComplianceLevel,",
          "  SessionMediaAsset,",
          "  VideoModelFilter,",
          "  VideoModelFilterInput,",
          "  VideoOperation,",
          "];",
          "export default video(config);",
          "",
        ].join("\n"),
      );
      await execFileAsync(process.execPath, [TSC_BIN, "-p", join(dir, "tsconfig.json")], {
        cwd: dir,
      });
      const buildEnv = { ...process.env };
      for (const key of Object.keys(buildEnv)) {
        if (key === "VERCEL" || (key.startsWith("VERCEL_") && !key.startsWith("VERCEL_GIT_"))) {
          delete buildEnv[key];
        }
      }
      await execFileAsync(
        process.execPath,
        [join(EVE_ROOT, "bin/eve.js"), "build", "--skip-sandbox-prewarm"],
        { cwd: dir, env: buildEnv },
      );
      const entry = await stat(join(dir, ".output/server/index.mjs"));
      assert.equal(entry.isFile(), true);
      assert.ok(entry.size > 0);
    } finally {
      const options = { recursive: true, force: true, maxRetries: 15, retryDelay: 200 };
      await rm(join(dir, "node_modules"), options).catch(() => {});
      await rm(dir, options);
    }
  });
});
