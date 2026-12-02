import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessor } from "@mdx-js/mdx";
import { describe, expect, it } from "vitest";
import config from "../../source.config";

async function configuredProcessor() {
  const options =
    typeof config.mdxOptions === "function" ? await config.mdxOptions() : config.mdxOptions;
  const plugins = options?.remarkPlugins;
  if (!Array.isArray(plugins)) throw new Error("Expected configured remark plugins");
  return createProcessor({ remarkPlugins: plugins });
}

describe("remarkIncludeParts", () => {
  it("splices eve:include links into one continuous document without touching normal links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-remark-parts-"));
    try {
      mkdirSync(join(dir, "_parts/guide"), { recursive: true });
      writeFileSync(
        join(dir, "_parts/guide/extra.mdx"),
        "## Stitched section\n\nBody from the partial.\n",
      );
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

      const processor = await configuredProcessor();
      const compiled = String(
        await processor.process({ path: parentPath, value: source } as never),
      );

      expect(compiled).toContain("normal link");
      expect(compiled).toContain("Stitched section");
      expect(compiled).toContain("Body from the partial.");
      expect(compiled).not.toContain("eve:include");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when an included partial is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-remark-parts-missing-"));
    try {
      const parentPath = join(dir, "guide.mdx");
      const source = '[Missing](./_parts/missing.mdx "eve:include")\n';
      const processor = await configuredProcessor();
      await expect(
        processor.run(processor.parse(source), { path: parentPath, value: source } as never),
      ).rejects.toThrow(/missing include target/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
