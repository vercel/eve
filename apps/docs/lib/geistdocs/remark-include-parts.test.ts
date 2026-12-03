import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessor } from "@mdx-js/mdx";
import { remarkHeading } from "fumadocs-core/mdx-plugins";
import { describe, expect, it } from "vitest";
import config from "../../source.config";

async function configuredProcessorWithPresetHeadings() {
  const options =
    typeof config.mdxOptions === "function" ? await config.mdxOptions() : config.mdxOptions;
  const rawPlugins = options?.remarkPlugins;
  const plugins =
    typeof rawPlugins === "function" ? rawPlugins([remarkHeading]) : (rawPlugins ?? []);
  if (!Array.isArray(plugins)) throw new Error("Expected configured remark plugins");
  return createProcessor({ remarkPlugins: plugins });
}

describe("remarkIncludeParts", () => {
  it("runs before remarkHeading so stitched headings receive IDs, TOC entries, and watch dependencies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-remark-parts-"));
    try {
      mkdirSync(join(dir, "_parts/guide"), { recursive: true });
      const partPath = join(dir, "_parts/guide/extra.mdx");
      writeFileSync(partPath, "## Stitched section\n\nBody from the partial.\n");
      const parentPath = join(dir, "guide.mdx");
      const source = [
        "## Intro",
        "",
        "Keep a [normal link](./_parts/guide/extra.mdx) untouched.",
        "",
        '[Extra section](./_parts/guide/extra.mdx "eve:include")',
        "",
        "## Closing",
        "",
        "Done.",
      ].join("\n");

      const dependencies: string[] = [];
      const processor = await configuredProcessorWithPresetHeadings();
      const vfile = await processor.process({
        path: parentPath,
        value: source,
        data: {
          _compiler: {
            addDependency(dep: string) {
              dependencies.push(dep);
            },
          },
        },
      } as never);
      const compiled = String(vfile);
      const toc = (vfile.data as { toc?: { url: string; title: string }[] }).toc ?? [];

      expect(compiled).toContain("normal link");
      expect(compiled).toContain("Stitched section");
      expect(compiled).toContain("Body from the partial.");
      expect(compiled).not.toContain("eve:include");
      expect(toc.map((entry) => entry.url)).toEqual(["#intro", "#stitched-section", "#closing"]);
      expect(dependencies).toEqual([partPath]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when an included partial is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-remark-parts-missing-"));
    try {
      const parentPath = join(dir, "guide.mdx");
      const source = '[Missing](./_parts/missing.mdx "eve:include")\n';
      const processor = await configuredProcessorWithPresetHeadings();
      await expect(processor.process({ path: parentPath, value: source } as never)).rejects.toThrow(
        /missing include target/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
