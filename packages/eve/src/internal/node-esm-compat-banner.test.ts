import { describe, expect, it, vi } from "vitest";

import {
  buildNodeEsmCompatBanner,
  createNodeEsmCompatBannerPlugin,
  stripUnusedNodeEsmCompatBanner,
} from "#internal/node-esm-compat-banner.js";

type TestProgram = Parameters<typeof buildNodeEsmCompatBanner>[0];
type TestPlugin = ReturnType<typeof createNodeEsmCompatBannerPlugin>;

const EMPTY_PROGRAM: TestProgram = { body: [] };

function programWithTopLevelBindings(...names: string[]): TestProgram {
  return {
    body: [
      {
        type: "VariableDeclaration",
        declarations: names.map((name) => ({ id: { type: "Identifier", name } })),
      },
    ],
  };
}

function renderChunk(
  plugin: TestPlugin,
  code: string,
  program: TestProgram = EMPTY_PROGRAM,
  chunk?: { readonly fileName?: string },
) {
  return plugin.renderChunk.call({ parse: () => program }, code, chunk);
}

describe("buildNodeEsmCompatBanner", () => {
  it("emits the path globals and the require shim when the chunk declares none", () => {
    const banner = buildNodeEsmCompatBanner(EMPTY_PROGRAM);

    expect(banner).toContain("const __filename = __eveFileURLToPath(import.meta.url);");
    expect(banner).toContain("const __dirname = __eveDirname(__filename);");
    expect(banner).toContain("const require = __eveCreateRequire(import.meta.url);");
  });

  it("omits __dirname when the chunk already declares it at the top level", () => {
    const banner = buildNodeEsmCompatBanner(programWithTopLevelBindings("__filename", "__dirname"));

    expect(banner).not.toContain("__dirname");
    expect(banner).not.toContain("__filename");
  });

  it("emits only the missing path global", () => {
    const banner = buildNodeEsmCompatBanner(programWithTopLevelBindings("__dirname"));

    expect(banner).toContain("const __filename = __eveFileURLToPath(import.meta.url);");
    expect(banner).not.toContain("const __dirname = __eveDirname(__filename);");
    expect(banner).not.toContain('from "node:path"');
  });

  it("does not read a chunk-provided __filename before it initializes", () => {
    const banner = buildNodeEsmCompatBanner(programWithTopLevelBindings("__filename"));

    expect(banner).not.toContain("const __filename");
    expect(banner).toContain(
      "const __dirname = __eveDirname(__eveFileURLToPath(import.meta.url));",
    );
  });

  it("omits the require shim when the chunk binds require", () => {
    const banner = buildNodeEsmCompatBanner(programWithTopLevelBindings("require"));

    expect(banner).not.toContain("__eveCreateRequire");
    expect(banner).not.toContain("const require");
  });

  it("does not treat bundler-suffixed bindings as compatibility globals", () => {
    const banner = buildNodeEsmCompatBanner(
      programWithTopLevelBindings("__filename$1", "__dirname$1", "require$1"),
    );

    expect(banner).toContain("const __filename = __eveFileURLToPath(import.meta.url);");
    expect(banner).toContain("const __dirname = __eveDirname(__filename);");
    expect(banner).toContain("const require = __eveCreateRequire(import.meta.url);");
  });

  it("ignores nested declarations inside functions", () => {
    const banner = buildNodeEsmCompatBanner({
      body: [
        {
          type: "FunctionDeclaration",
          body: {
            type: "BlockStatement",
            body: [
              {
                type: "VariableDeclaration",
                declarations: [{ id: { type: "Identifier", name: "__dirname" } }],
              },
            ],
          },
        },
      ],
    });

    expect(banner).toContain("const __dirname = __eveDirname(__filename);");
    expect(banner).toContain("const __filename = __eveFileURLToPath(import.meta.url);");
  });
});

describe("createNodeEsmCompatBannerPlugin", () => {
  it("does not parse chunks without possible compatibility declarations", () => {
    const parse = vi.fn(() => EMPTY_PROGRAM);
    const plugin = createNodeEsmCompatBannerPlugin();
    const result = plugin.renderChunk.call({ parse }, "export const value = __dirname;");
    expect(parse).not.toHaveBeenCalled();
    expect(result?.code).toContain("const __dirname =");
  });

  it.each([
    "let /* comment */ __dirname = '/';",
    "var // comment\n__dirname = '/';",
    "const first = (() => { return 1; })(), /* next */ __dirname = '/';",
    String.raw`const __dirn\u0061me = '/';`,
    String.raw`let value = 1, \u{5f}_filename = '/x';`,
    String.raw`const requir\u0065 = customRequire;`,
  ])("parses possible declarations: %s", (code) => {
    const parse = vi.fn(() => programWithTopLevelBindings("__dirname"));
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);
    expect(parse).toHaveBeenCalledOnce();
    expect(result?.code).not.toContain("const __dirname = __eveDirname");
  });

  it.each([
    "const line = `const __filename = fileURLToPath(import.meta.url);`; export const value = __dirname;",
    "const lines = ['var __dirname = x', \"let require = y\"]; export const value = __dirname;",
  ])("does not parse chunks that only quote a declaration: %s", (code) => {
    const parse = vi.fn(() => EMPTY_PROGRAM);
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);
    expect(parse).not.toHaveBeenCalled();
    expect(result?.code).toContain("const __dirname =");
  });

  it("does not parse chunks that only declare bundler-suffixed bindings", () => {
    const parse = vi.fn(() => EMPTY_PROGRAM);
    const code =
      "const require$1 = createRequire$1(import.meta.url);\nconst __filename$1 = fileURLToPath$1(import.meta.url), __dirname$1 = dirname$1(__filename$1);";
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);
    expect(parse).not.toHaveBeenCalled();
    expect(result?.code).toContain("const __dirname =");
  });

  it.each([
    String.raw`const separators = /[\u2028,\u2029]/; export const value = __dirname;`,
    String.raw`const label = "caf\u00e9", other\u0041 = 1; export const value = __dirname;`,
  ])("does not parse chunks whose unicode escapes cannot name a binding: %s", (code) => {
    const parse = vi.fn(() => EMPTY_PROGRAM);
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);
    expect(parse).not.toHaveBeenCalled();
    expect(result?.code).toContain("const __dirname =");
  });

  it("scans adjacent comments after a comma in linear time", () => {
    const comments = Array.from({ length: 26 }, (_, index) => `/** Timer ${index}. */`);
    const code = `export const timers = [first,\n${comments.join("\n")}\nsecond];\nexport const directory = __dirname;`;
    const parse = vi.fn(() => EMPTY_PROGRAM);
    const startedAt = performance.now();
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);

    // @timing-ok: linear-time guard on adjacent-comment scanning; quadratic behavior over the comment run explodes
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(parse).not.toHaveBeenCalled();
    expect(result?.code).toContain("const __dirname =");
  });

  it("parses a chunk that declares require instead of injecting a duplicate", () => {
    const parse = vi.fn(() => programWithTopLevelBindings("require"));
    const result = createNodeEsmCompatBannerPlugin().renderChunk.call(
      { parse },
      "const require = customRequire;",
    );
    expect(parse).toHaveBeenCalledOnce();
    expect(result?.code).not.toContain("__eveCreateRequire");
  });

  describe.each(["using", "await using"])("%s declarations", (declaration) => {
    it.each(["__filename", "__dirname", "require"])(
      "parses an existing %s binding instead of injecting a duplicate",
      (name) => {
        const parse = vi.fn(() => programWithTopLevelBindings(name));
        const code = `${declaration} /* resource */ ${name} = { [Symbol.dispose]() {} };`;
        const result = createNodeEsmCompatBannerPlugin().renderChunk.call({ parse }, code);

        expect(parse).toHaveBeenCalledOnce();
        expect(result?.code).not.toContain(`const ${name} =`);
      },
    );
  });

  it("omits bindings declared later in a top-level variable list", () => {
    const plugin = createNodeEsmCompatBannerPlugin();
    const chunk =
      "const logs = getLogs(), require = createRequire(import.meta.url), __filename = fileURLToPath(import.meta.url), __dirname = dirname(__filename);";

    expect(
      renderChunk(
        plugin,
        chunk,
        programWithTopLevelBindings("logs", "require", "__filename", "__dirname"),
      ),
    ).toBeNull();
  });

  it("prepends the banner to chunks that need it", () => {
    const plugin = createNodeEsmCompatBannerPlugin();
    const code = 'export const value = "noop";';
    const result = renderChunk(plugin, code, EMPTY_PROGRAM, { fileName: "agent.mjs" });

    expect(result).not.toBeNull();
    expect(result?.code).toMatch(/^import \{ fileURLToPath as __eveFileURLToPath \}/);
    expect(result?.code).toContain('export const value = "noop";');
    expect(result?.map).toEqual({
      version: 3,
      sources: ["agent.mjs"],
      sourcesContent: [code],
      names: [],
      mappings: ";;;;;;AAAA",
    });
  });

  it("maps original chunk lines after the prepended banner", () => {
    const plugin = createNodeEsmCompatBannerPlugin();
    const code = ['const value = "noop";', "export { value };"].join("\n");
    const result = renderChunk(plugin, code);

    expect(result?.map.mappings).toBe(";;;;;;AAAA;AACA");
  });
});

describe("stripUnusedNodeEsmCompatBanner", () => {
  const FULL_BANNER = [
    'import { fileURLToPath as __eveFileURLToPath } from "node:url";',
    'import { dirname as __eveDirname } from "node:path";',
    'import { createRequire as __eveCreateRequire } from "node:module";',
    "const __filename = __eveFileURLToPath(import.meta.url);",
    "__eveDirname(__filename);",
    "__eveCreateRequire(import.meta.url);",
  ].join("\n");

  it("strips compat banner imports when require only appears in strings or property keys", async () => {
    const code = [
      FULL_BANNER,
      'export async function task(input) { if (!input.prompt) throw new Error("clips require a prompt"); return { require: true }; }',
    ].join("\n");

    const stripped = await stripUnusedNodeEsmCompatBanner("generate.mjs", code);

    expect(stripped).not.toContain("node:url");
    expect(stripped).not.toContain("node:path");
    expect(stripped).not.toContain("node:module");
    expect(stripped).toContain("clips require a prompt");
  });

  it("keeps node:module when require is referenced as an identifier", async () => {
    const code = [
      'import { fileURLToPath as __eveFileURLToPath } from "node:url";',
      'import { dirname as __eveDirname } from "node:path";',
      'import { createRequire as __eveCreateRequire } from "node:module";',
      "const __filename = __eveFileURLToPath(import.meta.url);",
      "const __dirname = __eveDirname(__filename);",
      "const require = __eveCreateRequire(import.meta.url);",
      'export function load() { return require("node:fs"); }',
    ].join("\n");

    const stripped = await stripUnusedNodeEsmCompatBanner("load.mjs", code);

    expect(stripped).toContain('from "node:module"');
    expect(stripped).not.toContain('from "node:path"');
    expect(stripped).not.toContain('from "node:url"');
  });
});
